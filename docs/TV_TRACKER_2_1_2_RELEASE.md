# Tv Tracker 2.1.2

This release updates how SearchFix reviews client requests and checks supporting documents.

- A new client request can reopen a previously reviewed order. SearchFix checks for holds, corrections and matching team replies before repeating an analysis.
- SearchFix checks quotations and page references against the original PDFs. It flags disputed details for review when the evidence is insufficient.
- Reports and exports distinguish missing documents from documents that could not be verified.

Gemini analysis sends selected comments, filenames and document content, including original PDFs, to Google. Use a project approved for your order data.

To upgrade from 2.1.1, choose **Help → Check for updates** in Tv Tracker.
