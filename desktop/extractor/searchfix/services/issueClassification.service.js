import { geminiService } from './gemini.service.js';
import { recentCommentCandidates } from './commentSelection.service.js';
import { getCommentAnalysisSystemPrompt, getCommentAnalysisUserPrompt } from '../prompts/commentAnalysis.prompt.js';
import { ISSUE_TYPES, COMMENT_ONLY_TYPES } from '../config/issueTypes.js';
import {missingParts,requestParts,relationToClaim} from './claimContext.js';
import {guessDocumentType} from '../core.js';

const nonempty = value => typeof value === 'string' && value.trim();

const unresolved=(claim,reason)=>({
    issueType:'UNCLASSIFIED',claim,decision:'REVIEW_REQUIRED',reason,
    evidence:[],requiredDocuments:[]
});

function classifyRequest(item,index) {
    const claim=nonempty(item?.claim);
    if(!claim) return unresolved('Request '+(index+1),'The request text was missing. Check the original client comment.');
    const type=(nonempty(item.issueType)||'').toUpperCase().replace(/[\s-]+/g,'_');
    if(!ISSUE_TYPES.includes(type) || COMMENT_ONLY_TYPES.includes(type)) {
        const why=COMMENT_ONLY_TYPES.includes(type)?'This action needs a manual response.':
            'No supported document check matched this request.';
        return unresolved(claim,why);
    }
    return {
        issueType:type,claim,
        requiredDocuments:Array.isArray(item.requiredDocuments)?item.requiredDocuments:undefined,
        targetAttachmentNames:Array.isArray(item.targetAttachmentNames)?item.targetAttachmentNames:undefined,
        reason:nonempty(item.reason)||undefined
    };
}

// After the existing retry, recover omitted text only when the returned
// claims can be matched unambiguously to distinct sections of the comment.
function keepMissingRequests(issues,text) {
    const parts=requestParts(text);
    const remaining=new Set(parts.keys());
    const normalize=s=>s.toLowerCase().replace(/[\s.]+/g,' ').trim();
    for(const issue of issues) {
        const matches=parts.flatMap((part,i)=>normalize(part).includes(normalize(issue.claim))?[i]:[]);
        if(matches.length!==1 || !remaining.delete(matches[0])) {
            issues.push(unresolved('Additional client requests','Some requests could not be matched to the comment. Compare the claims with the original text.'));
            return;
        }
    }
    for(const i of remaining) issues.splice(i,0,unresolved(parts[i],'This request was omitted during classification. Check it manually.'));
}

export class IssueClassificationService {
    async analyzeComments(comments, availableAttachments = []) {
        const candidates = recentCommentCandidates(comments);
        const analysis = {
            selectedComment: null,
            contextCommentsUsed: [],
            selectionReason: '',
            roleReason: '',
            totalComments: comments.length,
            consideredComments: candidates.length
        };

        const review = reason => ({
            commentAnalysis: analysis,
            issues: [],
            terminal: 'REVIEW_REQUIRED',
            reason,
            nextSteps: ['Review the latest comments and clarify the current request.']
        });

        if (comments.some(c => !/^\d{4}-\d{2}-\d{2}$/.test(c.date || '') || !/^\d{2}:\d{2}(:\d{2})?$/.test(c.time || ''))) {
            return review('Comment dates or times are incomplete; the newest 15 comments cannot be established reliably.');
        }

        const prompt=getCommentAnalysisUserPrompt(candidates,availableAttachments);
        let parsed,chosen,repair='';
        for(let attempt=0;attempt<2;attempt++) {
            try {
                const raw=await geminiService.generateJSON(getCommentAnalysisSystemPrompt(),prompt+repair);
                parsed=typeof raw==='string'?JSON.parse(raw):raw;
            } catch(error) {
                if(error.pause) throw error;
                if(!(error instanceof SyntaxError) && !error.incomplete) throw error;
                parsed=null;
            }
            chosen=candidates.find(c=>c.id===parsed?.selectedCommentId);
            if(parsed?.selectedCommentId===null && nonempty(parsed.reason)) break;
            if(chosen && Array.isArray(parsed.contextCommentIds) &&
                parsed.contextCommentIds.every(id=>candidates.some(c=>c.id===id)) && !missingParts(chosen.text,parsed)) break;
            repair='\nRecheck the response. Return complete JSON. Cover each numbered item and separate heading in order. Only use these exact comment IDs: '+
                candidates.map(c=>c.id).join(', ')+'. Use [] for unused context. Never invent an ID.';
        }
        if (!chosen) {
            return review(nonempty(parsed?.reason) && parsed.selectedCommentId === null ? parsed.reason : 'Could not verify the latest client request.');
        }

        if (!['INTERNAL', 'CLIENT', 'SYSTEM', 'UNKNOWN'].includes(parsed.selectedRole) || !nonempty(parsed.selectionReason) || !nonempty(parsed.roleReason)) {
            return review('Could not verify the selected comment or author.');
        }

        const { sourceIndex, id, ...original } = chosen;
        analysis.selectedComment = { ...original, id, role: parsed.selectedRole };
        analysis.selectionReason = parsed.selectionReason.trim();
        analysis.roleReason = parsed.roleReason.trim();

        if (!Array.isArray(parsed.contextCommentIds) || parsed.contextCommentIds.some(cid => !candidates.some(c => c.id === cid))) {
            return review('Could not match the referenced comments.');
        }

        analysis.contextCommentsUsed = [...new Set(parsed.contextCommentIds)]
            .filter(cid => cid !== chosen.id)
            .map(cid => {
                const { sourceIndex: _s, ...c } = candidates.find(candidate => candidate.id === cid);
                return { ...c, purpose: 'AI-selected context' };
            });

        const reason = nonempty(parsed.reason) ? parsed.reason.trim() : '';
        const nextSteps = Array.isArray(parsed.nextSteps) ? parsed.nextSteps.filter(nonempty).map(s => s.trim()) : [];

        if (parsed.selectedRole === 'INTERNAL') {
            return {
                commentAnalysis: analysis,
                issues: [],
                terminal: 'IGNORED',
                reason: "AI selected our internal team's comment. " + (reason || analysis.selectionReason),
                nextSteps: nextSteps.length ? nextSteps : ['Follow up on the internal status if needed.']
            };
        }

        if (parsed.selectedRole !== 'CLIENT') {
            return review(reason || 'The selected author is not established as a client; review is required.');
        }

        if (parsed.disposition === 'REVIEW_REQUIRED') {
            const result=review(reason || 'Could not confidently identify the current request.');
            // A globally ambiguous request cannot authorize document checks.
            // Preserve any identified questions without adopting a verdict.
            if(Array.isArray(parsed.issues)) result.issues=parsed.issues.map(classifyRequest).map(issue=>
                issue.decision?issue:{issueType:issue.issueType,claim:issue.claim,decision:'REVIEW_REQUIRED',evidence:[],
                    reason:'Document checks did not start. Confirm the client request first.'});
            return result;
        }

        if (parsed.disposition === 'TASK_ACCEPTED' && Array.isArray(parsed.issues) && !parsed.issues.length && reason && nextSteps.length) {
            return {
                commentAnalysis: analysis,
                issues: [],
                terminal: 'ACCEPTED',
                decisionBasis: 'CLIENT_TASK',
                reason,
                nextSteps
            };
        }

        // Only a file-presence claim can bypass inspection of the documents.
        if (['ACCEPTED', 'DISPUTED'].includes(parsed.disposition)) {
            const names=new Set(availableAttachments.filter(a=>relationToClaim(a.timestamp,chosen)!=='after')
                .map(a=>a.fileName||a.name).filter(nonempty));
            const presenceOnly=i=>{
                if(!nonempty(i.claim) || !/\b(?:missing|missed|attach(?:ed|ment|ments)?|not provided)\b/i.test(i.claim) ||
                    /\b(?:certificate|cert|vm|checklist|vendor management|sheets?|pages?|incorrect|wrong|mismatch|revised|signed|delivered|incomplete|unavailable)\b/i.test(i.claim)) return false;
                const type=guessDocumentType(i.claim);
                if(!type) return false;
                const matches=name=>guessDocumentType(name)===type;
                return i.decision==='ACCEPTED' ? ![...names].some(matches) :
                    i.targetAttachmentNames.every(name=>names.has(name) && matches(name));
            };
            const verified=i=>i?.issueType==='MISSING_DOCUMENT' && !i.requiredDocuments?.length &&
                nonempty(i.reason) && Array.isArray(i.targetAttachmentNames) && presenceOnly(i) &&
                (i.decision==='ACCEPTED' ? !i.targetAttachmentNames.length :
                    i.decision==='DISPUTED' && i.targetAttachmentNames.length && i.targetAttachmentNames.every(name=>names.has(name)));
            if(!Array.isArray(parsed.issues) || !parsed.issues.length ||
                parsed.issues.some(i=>i?.decision==='ACCEPTED')!==(parsed.disposition==='ACCEPTED'))
                return review('The attachment list alone cannot verify this claim.');
            const mappedIssues = parsed.issues.map((i,index) => verified(i)?({
                issueType:i.issueType,claim:i.claim.trim(),decision:i.decision,reason:i.reason.trim(),
                targetAttachmentNames:i.targetAttachmentNames,
                requiredDocuments: []
            }):unresolved(nonempty(i?.claim)||'Request '+(index+1),'The attachment list alone cannot verify this claim.'));
            if(missingParts(chosen.text,parsed)) keepMissingRequests(mappedIssues,chosen.text);
            const incomplete=mappedIssues.find(issue=>issue.decision==='REVIEW_REQUIRED');
            if(incomplete) return {...review(incomplete.reason),issues:mappedIssues,manifestOnly:true};
            return {
                commentAnalysis: analysis,
                issues: mappedIssues,
                terminal: parsed.disposition,
                reason: reason || mappedIssues.find(issue=>issue.decision===parsed.disposition).reason,
                nextSteps: nextSteps.length ? nextSteps : [`Order verified: ${parsed.disposition.toLowerCase()}.`]
            };
        }

        if (parsed.disposition !== 'ANALYZE' || !Array.isArray(parsed.issues) || !parsed.issues.length) {
            return review('AI did not return a supported task or discrepancy classification.');
        }

        const issues=parsed.issues.map(classifyRequest);
        if(missingParts(chosen.text,parsed)) keepMissingRequests(issues,chosen.text);
        if(issues.every(issue=>issue.issueType==='UNCLASSIFIED')) {
            return {...review(issues[0].reason),issues};
        }
        return {commentAnalysis:analysis,issues,nextSteps,reason};
    }
}

export const issueClassificationService = new IssueClassificationService();
