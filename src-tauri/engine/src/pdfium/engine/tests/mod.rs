use super::*;

use std::io::Cursor;

use allsorts::{
    binary::read::ReadScope,
    font::{Font, MatchingPresentation},
    font_data::FontData,
};
use image::ImageFormat;

use crate::pdfium::geometry::{A4_LONG_POINTS, A4_SHORT_POINTS};
use crate::pdfium::library::PDFIUM_LIBRARY_NAME;
use crate::pdfium::page_numbers::{PageNumbersMode, PageNumbersPosition};

mod support;

mod a4_export;
mod annotations;
mod archive_export;
mod bookmarks;
mod compress;
mod cross_document_pages;
mod documents;
mod duplicate_pages;
mod file_changes;
mod file_sources;
mod image_dpi;
mod page_import;
mod page_numbers;
mod page_structure;
mod print;
mod rect_effect;
mod save_export;
mod sections;
mod signatures;
mod snapshot;
mod text_notes;
mod text_search;
mod watermark;
mod watermark_preview;
