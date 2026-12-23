import { geminiService } from "./gemini.service.js";
import {describeDocumentTypes,missingEvidenceTypes} from './evidenceCoverage.service.js';
import { getDecisionSystemPrompt, getDecisionUserPrompt } from "../prompts/decision.prompt.js";

import {checkVerdict,conflictingCopies} from './verdictChecks.js';
import {verdictPages,checkedIds} from './verdictPages.js';

const sourceNames=items=>new Intl.ListFormat('en').format([...new Set(items.map(item=>item.document).filter(Boolean))]);

export class DecisionEngine {
    /**
     * Evaluates a decision (ACCEPTED, DISPUTED, or REVIEW_REQUIRED) for an issue based on claim and evidence.
     *
     * @param {object} issue { issueType, claim, requiredDocuments }
     * @param {Array<object>} evidence List of extracted evidence items
     * @returns {Promise<{decision: "ACCEPTED" | "DISPUTED" | "REVIEW_REQUIRED", reason: string}>} Issue decision
     */
    async evaluateIssueDecision(issue, evidence = [], files = [], check = ()=>{}) {
        // Rule: If no evidence is available (e.g. required documents were not supplied), return REVIEW_REQUIRED
        if (!Array.isArray(evidence) || evidence.length === 0) {
            return {
                decision: "REVIEW_REQUIRED",
                reason: issue.requiredDocuments.length
                    ? 'No readable evidence was obtained from '+describeDocumentTypes(issue.requiredDocuments)+'.'
                    : 'No readable evidence was obtained for this claim.',
                nextSteps:["Obtain readable supporting evidence and review the claim again."]
            };
        }
        const mandatory=evidence.filter(item=>!issue.supportingDocuments?.includes(item.sourceType));
        const failed=mandatory.filter(item=>item.field==='documentAnalysisStatus' && item.value==='Processing Error');
        if (failed.length) {
            const why=[...new Set(failed.map(item=>item.finding).filter(Boolean))];
            const reason='Could not verify '+(sourceNames(failed)||'the source files')+'.';
            return {decision:'REVIEW_REQUIRED',reason:why.length===1?reason+' '+why[0]:reason,
                nextSteps:['Retry document analysis or review the named files manually.']};
        }

        const review=reason=>({decision:'REVIEW_REQUIRED',reason,nextSteps:['Check the original sources before deciding this issue.']});
        const unreadable=mandatory.filter(item=>item.evidenceStatus==='UNREADABLE');
        if(unreadable.length) return review('Could not read the relevant evidence in '+(sourceNames(unreadable)||'the source files')+'.');
        const conflicts=evidence.filter(item=>item.evidenceStatus==='CONFLICTING');
        if(conflicts.length) return review('The evidence needed to decide the claim conflicts in '+(sourceNames(conflicts)||'the source files')+'.');
        const citations=new Map();
        evidence.forEach((item,i)=>{
            if(item.evidenceStatus==='CITED' && item.quotedText?.trim() && item.finding?.trim())
                citations.set('E'+(i+1),item);
        });
        const uncited=items=>missingEvidenceTypes(issue.requiredDocuments,
            items.map(item=>({fileName:item.document,fileType:item.sourceType})),items,issue);
        const cited=[...citations.values()];
        const conflict=conflictingCopies(cited);
        if(conflict) return review(conflict);
        const missing=uncited(cited);
        if(!cited.length || missing.length) {
            const sources=missing.length?describeDocumentTypes(missing):sourceNames(evidence);
            return review('No verifiable quotation was found for '+(sources||'the required evidence')+'.');
        }
        const pages=await verdictPages(issue,citations,files,check);
        if(pages.error) return review('Could not reopen the original pages of '+pages.error+' for verification.');
        const systemPrompt = getDecisionSystemPrompt();
        const userPrompt = getDecisionUserPrompt(issue.issueType, issue.claim, issue.requiredDocuments, evidence,issue,pages);

        let problem='';
        for(let attempt=0;attempt<2;attempt++) {
            let parsed;
            try {
                const prompt=problem?JSON.stringify({...JSON.parse(userPrompt),verification:
                    'Recheck the original evidence once. '+problem+' Use only supplied IDs. If unresolved, return REVIEW_REQUIRED.'}):userPrompt;
                const raw=await geminiService.generateJSON(systemPrompt,prompt,'documents',pages.parts,pages.pages);
                parsed=typeof raw==='string'?JSON.parse(raw):raw;
            } catch(error) {
                if(error.pause || (!error.incomplete && !(error instanceof SyntaxError))) throw error;
                problem='Gemini could not compare the evidence for '+(sourceNames(evidence)||'this claim')+'.';
                continue;
            }
            const decision=parsed?.decision;
            const reason=typeof parsed?.reason==='string'?parsed.reason.trim():'';
            if(!reason || !['ACCEPTED','DISPUTED','REVIEW_REQUIRED'].includes(decision)) {
                problem='The verdict lacks an evidence-based explanation.';
                continue;
            }
            const ids=Array.isArray(parsed.supportingIds)?[...new Set(parsed.supportingIds)]:[];
            if(decision!=='REVIEW_REQUIRED') {
                if(parsed.conflicting===true || parsed.unreadable===true)
                    return review('Conflicting or unreadable evidence in '+(sourceNames(evidence)||'the source files')+'.');
                if(!ids.length || ids.some(id=>!citations.has(id))) {
                    problem='The verdict did not identify a verified quotation from '+(sourceNames(cited)||'the source files')+'.';
                    continue;
                }
                const used=ids.map(id=>citations.get(id));
                const confirmed=checkedIds(parsed,pages.refs);
                const unchecked=ids.find(id=>citations.get(id).page && !confirmed.has(id) && !pages.verified.includes(id));
                if(unchecked) {
                    const row=citations.get(unchecked);
                    problem='Check the quotation on page '+row.page+' of '+row.document+'.';
                    continue;
                }
                const unsupported=uncited(used);
                problem=unsupported.length?'The verdict did not cite verified evidence for '+describeDocumentTypes(unsupported)+'.':
                    checkVerdict(issue,cited,used,decision,reason);
                if(problem) continue;
            }
            return {
                decision,reason,supportingIds:decision==='REVIEW_REQUIRED'?[]:ids,
                commentSuggestion: decision!=='REVIEW_REQUIRED' && typeof parsed.commentSuggestion==='string' &&
                    !/\b(?:accept(?:ed)?|disput(?:e|ed))\b/i.test(parsed.commentSuggestion) ? parsed.commentSuggestion.trim() : '',
                nextSteps:Array.isArray(parsed.nextSteps)?parsed.nextSteps.filter(s=>typeof s==='string' && s.trim()):[]
            };
        }
        return review(problem);
    }

    /**
     * Computes the overall SearchFix order decision from individual issue decisions.
     * Any unresolved claim keeps the order open for human review.
     *       Else if any issue is ACCEPTED -> overall ACCEPTED.
     *       Else -> DISPUTED.
     *
     * @param {Array<{decision: string}>} issueResults List of issue decision objects
     * @returns {"ACCEPTED" | "DISPUTED" | "REVIEW_REQUIRED"} Overall decision
     */
    calculateOverallDecision(issueResults) {
        if (!Array.isArray(issueResults) || issueResults.length === 0) {
            return "REVIEW_REQUIRED";
        }

        const decisions = issueResults.map(i => i.decision);

        if (decisions.includes("REVIEW_REQUIRED")) {
            return "REVIEW_REQUIRED";
        }
        if (decisions.includes("ACCEPTED")) return "ACCEPTED";

        return "DISPUTED";
    }
}

export const decisionEngine = new DecisionEngine();
