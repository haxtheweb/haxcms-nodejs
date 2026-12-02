// mammoth loads on first use, not at startup
const { boundZipBuffer } = require("../../../lib/boundedZip.js");
const {
  stripMSWord,
  processDocxHtml,
  htmlToPdfBuffer,
} = require("../../../lib/convertUtils.js");
// Security (SEC-ROUTE): client-safe exception text (no paths / stack internals)
const { clientSafeErrorDetail } = require("../../../lib/clientErrorMessage.js");

/**
 * POST /system/api/v1/actions/docx-to-pdf
 * Convert an uploaded .docx or .doc file to a PDF document.
 *
 * Expects multipart/form-data with a file field (any field name is accepted).
 * Returns the PDF as a binary download response.
 */
async function convertDocxToPdf(req, res) {
  let originalname = null;
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        status: 400,
        data: { error: "No file uploaded", contents: "", filename: null },
      });
    }

    const file = req.files[0];
    originalname = file.originalname;
    if (!/\.docx$/i.test(originalname)) {
      return res.status(400).json({
        status: 400,
        data: {
          error: `Invalid file type. Expected .docx, got: ${originalname}`,
          contents: "",
          filename: originalname,
        },
      });
    }

    const fs = require("fs-extra");
    let buffer;
    try {
      buffer = fs.readFileSync(file.path);
    } catch (e) {
      return res.status(400).json({
        status: 400,
        data: {
          error: `Unable to read uploaded file: ${clientSafeErrorDetail(e)}`,
          contents: "",
          filename: originalname,
        },
      });
    }
    if (!buffer || buffer.length === 0) {
      return res.status(400).json({
        status: 400,
        data: {
          error: "Uploaded file is empty",
          contents: "",
          filename: originalname,
        },
      });
    }

    const mammothOptions = {
      styleMap: ["u => em", "strike => del"],
    };

    let html = "";
    try {
      const { convertToHtml } = require("mammoth");
      const result = await convertToHtml(
        { buffer: await boundZipBuffer(buffer, "docx") },
        mammothOptions,
      );
      html = result.value;
      html = processDocxHtml(html);
      html = stripMSWord(html);
    } catch (e) {
      return res.status(400).json({
        status: 400,
        data: {
          error: `Error converting document to HTML: ${clientSafeErrorDetail(e)}`,
          contents: "",
          filename: originalname,
        },
      });
    }

    let pdfBuffer;
    try {
      pdfBuffer = await htmlToPdfBuffer(html);
    } catch (e) {
      return res.status(400).json({
        status: 400,
        data: {
          error: `Error converting HTML to PDF: ${clientSafeErrorDetail(e)}`,
          contents: "",
          filename: originalname,
        },
      });
    }

    const pdfFilename = originalname.replace(/\.docx$/i, ".pdf");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${pdfFilename}"`,
    );
    res.setHeader("Content-Length", String(pdfBuffer.length));
    res.setHeader("Cache-Control", "no-store, no-cache");
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("docxToPdf: Error processing file:", error.message);
    return res.status(400).json({
      status: 400,
      data: {
        error: `Error processing Word document: ${clientSafeErrorDetail(error)}`,
        contents: "",
        filename: originalname,
      },
    });
  }
}

module.exports = { convertDocxToPdf };
