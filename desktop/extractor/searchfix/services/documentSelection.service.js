import { DOCUMENT_TYPES, getRequiredDocumentTypes } from "../config/documentMappings.js";
import {guessDocumentType,parseRecencyScore} from '../core.js';
export {guessDocumentType,parseRecencyScore};
const checklistMentioned=claim=>/\bcheck\s*list\b/i.test(claim);

// A claim about the pages of the plat attachment can be checked independently.
// Claims comparing the plat with the completed report still need that report.
function isPlatAttachmentPageClaim(issue, requiredDocs) {
    if (issue.issueType !== "PLAT_MAP_DISCREPANCY" || requiredDocs.includes("VENDOR_MANAGEMENT")) return false;
    const claim = issue.claim || "";
    const comparesOtherContent = /\b(?:typed report|typing assistant|report notes|legal description|vesting|acreage|parcel)\b/i.test(claim);
    const mentionsPlat = /\bplat\b/i.test(claim);
    const describesPageCount = /\b(?:sheets?|pages?)\s+\d+\s*(?:of|\/)\s*\d+\b/i.test(claim) ||
        /\b(?:missing|incomplete|omitted)\s+(?:(?:plat|map)\s+)?(?:sheets?|pages?)\b/i.test(claim) ||
        /\bonly\s+(?:\d+|one|two|a single)\s+(?:sheets?|pages?)\b/i.test(claim);
    return mentionsPlat && describesPageCount && !comparesOtherContent;
}

export class DocumentSelectionService {
    /**
     * Finds the best matching attachment filename from available attachments for a given document type.
     * Prioritizes the most recent attachment when duplicates exist.
     * If TYPED_REPORT is not found in attachments, returns "TYPED REPORT".
     * If TA is not found in attachments, returns "TYPING ASSISTANT".
     */
    findBestAttachmentForType(docType, availableAttachments = []) {
        if (!Array.isArray(availableAttachments) || availableAttachments.length === 0) {
            if (docType === "TYPED_REPORT") return "TYPED REPORT";
            if (docType === "TA") return "TYPING ASSISTANT";
            return undefined;
        }

        const matches = availableAttachments.filter(att => {
            const name = att.fileName || att.name || "";
            if (docType === "TA" && (att.isTxt || name.toLowerCase().endsWith(".txt") || /\btyping\s*assistant\b/i.test(name))) {
                return true;
            }
            return guessDocumentType(name) === docType;
        });

        if (matches.length > 0) {
            matches.sort((a, b) => parseRecencyScore(b) - parseRecencyScore(a));
            return matches[0].fileName || matches[0].name;
        }

        if (docType === "TYPED_REPORT") return "TYPED REPORT";
        if (docType === "TA") return "TYPING ASSISTANT";
        return undefined;
    }

    /**
     * Determines required document types dynamically based on AI classification and global document knowledge.
     *
     * @param {Array<{issueType: string, claim: string, requiredDocuments?: Array<string>, targetAttachmentNames?: Array<string>, decision?: string, reason?: string}>} issues List of issues
     * @param {Array<Object>} availableAttachments Optional list of available attachments manifest
     * @returns {Array<{issueType: string, claim: string, requiredDocuments: Array<string>, targetAttachmentNames?: Array<string>, reason?: string}>} Issues with required documents attached
     */
    selectRequiredDocuments(issues, availableAttachments = []) {
        if (!Array.isArray(issues)) return [];

        return issues.map(issue => {
            let requiredDocs = [];
            if (Array.isArray(issue.requiredDocuments) && issue.requiredDocuments.length > 0) {
                requiredDocs = issue.requiredDocuments.filter(docType => DOCUMENT_TYPES.includes(docType));
            }
            if (!requiredDocs.length && issue.issueType) {
                requiredDocs = getRequiredDocumentTypes(issue.issueType);
            }

            if (isPlatAttachmentPageClaim(issue, requiredDocs)) {
                requiredDocs = ["MAP"];
                // A listed search package can include the other plat sheet.
                if (availableAttachments.some(file => guessDocumentType(file.name || file.fileName) === "SEARCH_PACKAGE")) {
                    requiredDocs.push("SEARCH_PACKAGE");
                }
            }

            const claim=issue.claim||'';
            const optional=new Set();
            const support=type=>{
                if(requiredDocs.includes(type)) {
                    requiredDocs=requiredDocs.filter(doc=>doc!==type);
                    optional.add(type);
                }
            };
            const vendor=/\b(?:vm|vendor management|vendor instructions?)\b/i.test(claim) ||
                issue.issueType==='VENDOR_REQUIREMENT_DISCREPANCY';
            if(vendor) requiredDocs.push('VENDOR_MANAGEMENT');
            // Anchor parcel comparisons to the actual sources named in the
            // request. The classifier can suggest extra sources between runs.
            const writtenParcel=['LEGAL_DESCRIPTION_MISMATCH','PARCEL_MISMATCH','PROPERTY_IDENTIFICATION'].includes(issue.issueType);
            const taxSheet=/\btax\s*(?:sheet|snapshot|roll|record|bill)s?\b/i.test(claim);
            const instruments=issue.issueType==='MISSING_DOCUMENT' && taxSheet &&
                /\b(?:instruments?|recorded documents?|recording references?)\b/i.test(claim);
            const recordedChain=issue.issueType==='CHAIN_BREAK' && /\b(?:probates?|affidavits?|recorded deeds?)\b/i.test(claim);
            if(/\b(?:probates?|affidavits?)\b/i.test(claim)) optional.add('RECORDED_DOCUMENT');
            const vesting=issue.issueType==='VESTING_DISCREPANCY' && taxSheet;
            if(!vendor && (writtenParcel || instruments || recordedChain || vesting)) {
                if(taxSheet) requiredDocs.push('TAX');
                if(/\b(?:PA snapshot|property assessment|property appraiser)\b/i.test(claim) ||
                    (taxSheet && /\bPA\b/.test(claim))) requiredDocs.push('PA');
                if(instruments || recordedChain || /\b(?:deeds?|recorded documents?|search package)\b/i.test(claim))
                    requiredDocs.push('SEARCH_PACKAGE');
                if(writtenParcel && /\b(?:recorded legal description|legal description (?:file|attachment))\b/i.test(claim))
                    requiredDocs.push('LEGAL_DESCRIPTION');
                if(instruments || recordedChain) {
                    if(/\b(?:index|indexes|indices)\b/i.test(claim)) requiredDocs.push('INDEX');
                    else {
                        support('INDEX');
                        optional.add('INDEX');
                    }
                }
                if(instruments && !/\b(?:thr|transaction history)\b/i.test(claim)) {
                    support('THR');
                    if(!checklistMentioned(claim)) support('CHECKLIST');
                }
                if((instruments || recordedChain) &&
                    !/\b(?:reported|report|typed|typing|draft|ta|deliverable|omitted|our work)\b/i.test(claim)) {
                    support('TYPED_REPORT');
                    support('TA');
                }
            }
            const checklist=checklistMentioned(claim) || issue.issueType==='CHECKLIST_DISCREPANCY';
            if(checklist) requiredDocs.push('CHECKLIST');
            if(issue.issueType==='NAME_SEARCH_MISSING' && /\b(?:names searched|name list)\b/i.test(claim) &&
                /\b(?:typing assistant|ta|typed report)\b/i.test(claim) && !/\b(?:index|indexes|indices)\b/i.test(claim))
                support('INDEX');
            if(!vendor && checklist && !issue.requiredDocuments?.includes('VENDOR_MANAGEMENT')) support('VENDOR_MANAGEMENT');
            if(/\b(?:typed report|final report|on (?:the )?report)\b/i.test(claim) || issue.issueType==='TYPING_ERROR')
                requiredDocs.push('TYPED_REPORT');
            if(/\b(?:ta|typing assistant|draft notes)\b/i.test(claim)) requiredDocs.push('TA');
            else if(requiredDocs.includes('TYPED_REPORT')) support('TA');
            if(requiredDocs.includes('TYPED_REPORT') && !requiredDocs.includes('TA')) optional.add('TA');
            if(!vendor && requiredDocs.includes('SEARCH_PACKAGE')) {
                if(['CHAIN_BREAK','ASSIGNMENT_CHAIN_DISCREPANCY','VESTING_DISCREPANCY','DEED_DISCREPANCY'].includes(issue.issueType)
                    && !/\b(?:thr|transaction history)\b/i.test(claim)) support('THR');
                if(writtenParcel &&
                    /\b(?:acreage|acres?|parcel|apn|section|tax id)\b/i.test(claim) && !/\b(?:map|plat|survey|boundary|boundaries)\b/i.test(claim)) {
                    support('MAP');
                    optional.add('MAP');
                    if(!/\b(?:recorded legal description|legal description (?:file|attachment)|standalone legal)\b/i.test(claim) &&
                        (requiredDocs.includes('PA') || requiredDocs.includes('TAX'))) support('LEGAL_DESCRIPTION');
                }
            }
            const hasChecklist=availableAttachments.some(f=>guessDocumentType(f.name||f.fileName)==='CHECKLIST');
            if(checklist && /\b(?:thr|transaction history)\b/i.test(claim)) requiredDocs.push('THR');
            const conditionalTHR=requiredDocs.includes('THR') && hasChecklist &&
                /\b(?:not attached|not provided|not uploaded|not in attachments|(?:missed|failed) to attach|missing|unavailable|not available|no open mortgage)\b/i.test(claim) &&
                /\b(?:thr|transaction history)\b/i.test(claim) &&
                !availableAttachments.some(f=>guessDocumentType(f.name||f.fileName)==='THR');
            if(conditionalTHR) {
                // Can the original work document a permitted exception? Never
                // infer compliance just because the THR is absent.
                support('THR');
                requiredDocs.push('CHECKLIST','TYPED_REPORT');
            } else if(/\b(?:thr|transaction history|no open mortgage)\b/i.test(claim) && hasChecklist) optional.add('CHECKLIST');
            const finalDocs=[...new Set(requiredDocs)];

            return {
                ...issue,
                decision: undefined, // Clear any premature decision; final decision occurs in Step 2
                requiredDocuments: finalDocs,
                conditionalTHR,
                supportingDocuments:[...optional].filter(type=>!finalDocs.includes(type))
            };
        });
    }
}

export const documentSelectionService = new DocumentSelectionService();
