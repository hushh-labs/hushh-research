"""Read a mail attachment with the qualified parser that runs inside the pod.

PDF and CSV text is read by the isolated document subprocess the pod already runs for receipts
(#9736 Phase 1, #10207): a bounded child process with its own limits, no virus-scanner socket and
no retired Drive worker. Only the file's own text comes back. Nothing is stored and no link inside
a document is followed.

A file this cannot read (a type it does not read, too large, protected, damaged, or scanned with no
text) raises, and every caller treats that as "the owner reviews the document", never as the
document having been read or the obligation having been settled.
"""

from __future__ import annotations

from hushh_mcp.services.drive_document_parser import ParsedText
from hushh_mcp.services.google_drive_adapter import DriveReadError

MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
ATTACHMENT_MIMES = frozenset({"application/pdf", "text/csv"})


class InPodAttachmentParser:
    """The reader given to the mail agents: `await parser(content=..., mime_type=...)`."""

    @property
    def available(self) -> bool:
        return True

    async def __call__(self, *, content: bytes, mime_type: str) -> ParsedText:
        if mime_type not in ATTACHMENT_MIMES:
            raise DriveReadError("invalid_document")
        if not 0 < len(content) <= MAX_ATTACHMENT_BYTES:
            raise DriveReadError("file_too_large")
        from hushh_mcp.services.drive_document_processor import IsolatedDocumentParser

        return await IsolatedDocumentParser().parse(content=content, mime_type=mime_type, live=True)


async def parse_mail_attachment(content: bytes, mime_type: str) -> ParsedText:
    return await InPodAttachmentParser()(content=content, mime_type=mime_type)
