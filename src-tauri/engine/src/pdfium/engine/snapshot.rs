use std::io::Cursor;

use super::*;

/// PDFium needs its input for the document's lifetime. Share that same buffer
/// with rollback until the first edit, without even a copy at open.
pub(super) enum DocumentSnapshot {
    Shared(Arc<Vec<u8>>),
    Owned(Vec<u8>),
}

impl AsRef<[u8]> for DocumentSnapshot {
    fn as_ref(&self) -> &[u8] {
        match self {
            Self::Shared(bytes) => bytes,
            Self::Owned(bytes) => bytes,
        }
    }
}

impl DocumentSnapshot {
    pub(super) fn new(bytes: Vec<u8>) -> Self {
        // Imports can grow past the custom reader's unsigned long (32 bits
        // on Windows). Give PDFium the only buffer in that case.
        if std::os::raw::c_ulong::try_from(bytes.len()).is_err() {
            Self::Owned(bytes)
        } else {
            Self::Shared(Arc::new(bytes))
        }
    }

    pub(super) fn load(
        self,
        pdfium: &'static Pdfium,
    ) -> Result<(PdfDocument<'static>, Option<Self>), PdfiumError> {
        match self {
            Self::Owned(bytes) => Ok((pdfium.load_pdf_from_byte_vec(bytes, None)?, None)),
            Self::Shared(ref bytes) => {
                let reader = Cursor::new(Self::Shared(Arc::clone(bytes)));
                Ok((pdfium.load_pdf_from_reader(reader, None)?, Some(self)))
            }
        }
    }
}

impl OpenDocument {
    pub(super) fn snapshot(&mut self) -> Result<DocumentSnapshot, String> {
        // An import may release the lock between files. Its original bytes
        // must no longer be offered once even the first file has gone in.
        if let Some(snapshot) = self.clean_snapshot.take() {
            return Ok(snapshot);
        }

        self.document
            .save_to_bytes()
            .map(DocumentSnapshot::new)
            .map_err(|error| format!("PDFium could not snapshot the document: {error}"))
    }
}

impl PdfiumEngine {
    pub(super) fn restore_document_snapshot(
        &self,
        entry: &mut OpenDocument,
        snapshot: DocumentSnapshot,
        cause: String,
    ) -> String {
        match self.load_document_snapshot(entry, snapshot) {
            Ok(()) => cause,
            Err(error) => format!(
                "{cause}; PDFium also could not roll the document back to its previous bytes: {error}"
            ),
        }
    }

    pub(super) fn load_document_snapshot(
        &self,
        entry: &mut OpenDocument,
        snapshot: DocumentSnapshot,
    ) -> Result<(), String> {
        entry.page_undo = None;
        (entry.document, entry.clean_snapshot) = snapshot
            .load(self.pdfium)
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}
