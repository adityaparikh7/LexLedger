import { Router, Request, Response } from 'express';
import db, { generateInvoiceNumber } from '../db';
import { generatePDF } from '../services/pdfGenerator';
import { generateExcel } from '../services/excelGenerator';
import { generateExportExcel } from '../services/exportGenerator';
import { composeEmail, saveTempPDF, type EmailClient } from '../services/mailComposer';
import { getFirmProfile } from '../routes/settings';
import { toLocalDateString, isValidDateString } from '../dates';
import archiver from 'archiver';
import path from 'path';
import fs from 'fs';
import puppeteer from 'puppeteer';
const router = Router();
const COPIES_DIR = process.env.COPIES_PATH || path.join(__dirname, '..', '..', '..', 'copies');
if (!fs.existsSync(COPIES_DIR)) {
  fs.mkdirSync(COPIES_DIR, { recursive: true });
}

/** Builds the standardised fee-memo base name (no extension).
 *  Format: "Fee Memo No: {invoice_number} {client_name} {dd-mm-yyyy}"
 *  Special characters unsafe for filenames are stripped/replaced. */
function buildFeeMemoName(invoiceNumber: string, clientName: string, date: string): string {
  // Reformat yyyy-mm-dd → dd-mm-yyyy
  const parts = date.split('T')[0].split('-');
  const formattedDate = parts.length === 3 ? `${parts[2]}-${parts[1]}-${parts[0]}` : date;
  const safeName = `Fee Memo No- ${invoiceNumber} ${clientName} ${formattedDate}`
    .replace(/[\/\\:*?"<>|]/g, '-') // replace chars illegal on Windows/macOS
    .trim();
  return safeName;
}
interface LineItem {
  id?: number;
  description: string;
  hours: number;
  rate: number;
  amount: number;
}
interface PaymentEntry {
  id?: number;
  date: string;
  amount_received: number;
  tds_amount: number;
}

// Helper: sync invoice aggregate payment fields from payments table
function syncInvoicePaymentAggregates(invoiceId: number | string) {
  const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ?').all(invoiceId) as any[];
  const totalReceived = payments.reduce((sum: number, p: any) => sum + (p.amount_received || 0), 0);
  const totalTds = payments.reduce((sum: number, p: any) => sum + (p.tds_amount || 0), 0);
  const latestPayment = payments.length > 0 ? payments.sort((a: any, b: any) => b.date.localeCompare(a.date))[0] : null;
  db.prepare(
    "UPDATE invoices SET amount_received = ?, tds_amount = ?, date_paid = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(totalReceived, totalTds, latestPayment ? latestPayment.date : null, invoiceId);
}

// Helper: replace all payments for an invoice
function replacePayments(invoiceId: number | string, payments: PaymentEntry[]) {
  db.prepare('DELETE FROM payments WHERE invoice_id = ?').run(invoiceId);
  const insertPayment = db.prepare(
    'INSERT INTO payments (invoice_id, date, amount_received, tds_amount) VALUES (?, ?, ?, ?)'
  );
  for (const p of payments) {
    insertPayment.run(invoiceId, p.date, p.amount_received || 0, p.tds_amount || 0);
  }
  syncInvoicePaymentAggregates(invoiceId);
}
// GET all invoices
router.get('/', (req: Request, res: Response) => {
  try {
    const { status, client_id } = req.query;
    let query = `
      SELECT i.*, c.name as client_name, c.email as client_email
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
    `;
    const conditions: string[] = [];
    const params: any[] = [];
    if (status) {
      conditions.push('i.status = ?');
      params.push(status);
    }
    if (client_id) {
      conditions.push('i.client_id = ?');
      params.push(client_id);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY i.created_at DESC';
    const invoices = db.prepare(query).all(...params);
    res.json(invoices);
  } catch (err: any) {
    console.error('Error fetching invoices:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// GET export invoices as Excel. Optional filters (combinable):
//   startDate + endDate (must be given together) — invoice date range
//   client_id — a single client's invoices
// With no filters, every invoice is exported.
router.get('/export', async (req: Request, res: Response) => {
  try {
    const startDate = typeof req.query.startDate === 'string' && req.query.startDate ? req.query.startDate : null;
    const endDate = typeof req.query.endDate === 'string' && req.query.endDate ? req.query.endDate : null;
    const clientIdParam = typeof req.query.client_id === 'string' && req.query.client_id ? req.query.client_id : null;

    if (!startDate !== !endDate) {
      return res.status(400).json({ error: 'startDate and endDate must be provided together' });
    }
    if (startDate && endDate) {
      if (!isValidDateString(startDate) || !isValidDateString(endDate)) {
        return res.status(400).json({ error: 'startDate and endDate must be valid dates in YYYY-MM-DD format' });
      }
      // YYYY-MM-DD strings compare correctly as text
      if (startDate > endDate) {
        return res.status(400).json({ error: 'startDate must be on or before endDate' });
      }
    }

    // Resolve the client (if filtering by one) so a bad id gives a clear error and we can name the file
    let client: { id: number; name: string } | undefined;
    if (clientIdParam) {
      const clientId = Number(clientIdParam);
      if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ error: 'client_id must be a valid client id' });
      }
      client = db.prepare('SELECT id, name FROM clients WHERE id = ?').get(clientId) as { id: number; name: string } | undefined;
      if (!client) {
        return res.status(404).json({ error: 'Client not found' });
      }
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (client) {
      conditions.push('i.client_id = ?');
      params.push(client.id);
    }
    if (startDate && endDate) {
      conditions.push('i.date >= ? AND i.date <= ?');
      params.push(startDate, endDate);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const invoices = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      ${where}
      ORDER BY i.date ASC
    `).all(...params) as any[];

    // Enrich each invoice with line_items and payments
    const enriched = invoices.map((inv: any) => {
      const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(inv.id) as any[];
      const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY date ASC').all(inv.id) as any[];
      return { ...inv, line_items: lineItems, payments };
    });

    const excelBuffer = await generateExportExcel(enriched);

    // Filename: Invoice_Records[_{Client}]_{start_to_end | All_Time}.xlsx (kept in sync with client/src/api.ts)
    const clientPart = client ? `_${client.name.replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_') || 'Client'}` : '';
    const rangePart = startDate && endDate
      ? `${startDate.replace(/[^0-9-]/g, '-')}_to_${endDate.replace(/[^0-9-]/g, '-')}`
      : 'All_Time';
    const fileName = `Invoice_Records${clientPart}_${rangePart}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(excelBuffer);
  } catch (err: any) {
    console.error('Error exporting invoices:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// GET export invoices as PDFs (ZIP) for a client
router.get('/export-pdfs', async (req: Request, res: Response) => {
  try {
    const { client_id, status } = req.query;
    if (!client_id) {
      return res.status(400).json({ error: 'client_id is required' });
    }

    // Build query with optional status filter
    let query = `
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.client_id = ?
    `;
    const params: any[] = [client_id];

    if (status && status !== 'all') {
      query += ' AND i.status = ?';
      params.push(status);
    }
    query += ' ORDER BY i.date ASC';

    const invoices = db.prepare(query).all(...params) as any[];

    if (invoices.length === 0) {
      return res.status(404).json({ error: 'No invoices found for the selected criteria' });
    }

    // Get the client name for the ZIP filename
    const clientName = (invoices[0].client_name || 'Client').replace(/[^a-zA-Z0-9_\- ]/g, '');
    const statusLabel = status && status !== 'all' ? `_${status}` : '';
    const zipFileName = `${clientName}${statusLabel}_Invoices.zip`;

    // Set response headers for ZIP download
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFileName}"`);

    // Create archive and pipe to response
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (err: Error) => {
      throw err;
    });
    archive.pipe(res);

    // Launch a single browser for the entire batch to improve performance
    const launchOptions: Parameters<typeof puppeteer.launch>[0] = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    };
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
      launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    }
    const browser = await puppeteer.launch(launchOptions);

    try {
      // Generate PDF for each invoice and append to archive
      for (const invoice of invoices) {
        const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(invoice.id) as any[];
        const pdfBuffer = await generatePDF(invoice, lineItems, browser);
        const entryName = buildFeeMemoName(
          invoice.invoice_number,
          invoice.client_name || 'Client',
          invoice.date || ''
        );
        archive.append(pdfBuffer, { name: `${entryName}.pdf` });
      }
    } finally {
      await browser.close().catch(console.error);
    }

    await archive.finalize();
  } catch (err: any) {
    console.error('Error exporting bulk PDFs:', err);
    // Only send error if headers haven't been sent yet
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate PDF export' });
    }
  }
});
// GET single invoice with line items
router.get('/:id', (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id);
    const copies = db.prepare('SELECT * FROM invoice_copies WHERE invoice_id = ? ORDER BY created_at DESC').all(req.params.id);
    const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY date ASC').all(req.params.id);
    res.json({ ...invoice, line_items: lineItems, copies, payments });
  } catch (err: any) {
    console.error('Error fetching invoice:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// POST create invoice
router.post('/', (req: Request, res: Response) => {
  try {
    const { client_id, date, date_paid, notes, tax_rate, line_items, case_name, case_party1_type, case_plaintiff, case_party2_type, case_defendant, amount_received, tds_amount, payments } = req.body;
    if (!client_id) return res.status(400).json({ error: 'Client is required' });
    if (!line_items || line_items.length === 0) return res.status(400).json({ error: 'At least one service/line item is required' });
    const invoiceDate = date || toLocalDateString(new Date());
    const taxRate = tax_rate || 0;
    // Calculate totals
    let subtotal = 0;
    for (const item of line_items as LineItem[]) {
      item.amount = (item.hours || 0) * (item.rate || 0);
      if (item.amount === 0 && item.rate) item.amount = item.rate;
      subtotal += item.amount;
    }
    const taxAmount = subtotal * (taxRate / 100);
    const total = subtotal + taxAmount;
    const insertInvoice = db.prepare(`
      INSERT INTO invoices (invoice_number, client_id, date, date_paid, status, notes, case_name, case_party1_type, case_plaintiff, case_party2_type, case_defendant, subtotal, tax_rate, tax_amount, total, amount_received, tds_amount)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLineItem = db.prepare(`
      INSERT INTO line_items (invoice_id, description, hours, rate, amount)
      VALUES (?, ?, ?, ?, ?)
    `);
    const transaction = db.transaction(() => {
      const invoiceNumber = generateInvoiceNumber(invoiceDate);
      const result = insertInvoice.run(
        invoiceNumber, client_id, invoiceDate, date_paid || null, notes || null,
        case_name || null, case_party1_type || null, case_plaintiff || null,
        case_party2_type || null, case_defendant || null,
        subtotal, taxRate, taxAmount, total,
        amount_received || 0, tds_amount || 0
      );
      const invoiceId = result.lastInsertRowid;
      for (const item of line_items as LineItem[]) {
        insertLineItem.run(invoiceId, item.description, item.hours || 0, item.rate || 0, item.amount);
      }
      if (payments && payments.length > 0) {
        replacePayments(invoiceId as number, payments);
      }
      return invoiceId;
    });
    const invoiceId = transaction();
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(invoiceId) as any;
    const items = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(invoiceId);
    res.status(201).json({ ...invoice, line_items: items });
  } catch (err: any) {
    console.error('Error creating invoice:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// PUT update invoice
router.put('/:id', (req: Request, res: Response) => {
  try {
    const existing = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Invoice not found' });
    const { client_id, invoice_number, date, date_paid, status, notes, tax_rate, line_items, created_at, case_name, case_party1_type, case_plaintiff, case_party2_type, case_defendant, amount_received, tds_amount, payments } = req.body;
    const taxRate = tax_rate ?? existing.tax_rate;
    let subtotal = 0;
    if (line_items) {
      for (const item of line_items as LineItem[]) {
        item.amount = (item.hours || 0) * (item.rate || 0);
        if (item.amount === 0 && item.rate) item.amount = item.rate;
        subtotal += item.amount;
      }
    } else {
      subtotal = existing.subtotal;
    }
    const taxAmount = subtotal * (taxRate / 100);
    const total = subtotal + taxAmount;
    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE invoices SET client_id = ?, invoice_number = ?, date = ?, date_paid = ?, status = ?, notes = ?,
        case_name = ?, case_party1_type = ?, case_plaintiff = ?, case_party2_type = ?, case_defendant = ?,
        subtotal = ?, tax_rate = ?, tax_amount = ?, total = ?, amount_received = ?, tds_amount = ?,
        created_at = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(
        client_id || existing.client_id,
        invoice_number || existing.invoice_number,
        date || existing.date,
        date_paid !== undefined ? date_paid : existing.date_paid,
        status || existing.status,
        notes !== undefined ? notes : existing.notes,
        case_name !== undefined ? case_name : (existing.case_name ?? null),
        case_party1_type !== undefined ? case_party1_type : (existing.case_party1_type ?? null),
        case_plaintiff !== undefined ? case_plaintiff : (existing.case_plaintiff ?? null),
        case_party2_type !== undefined ? case_party2_type : (existing.case_party2_type ?? null),
        case_defendant !== undefined ? case_defendant : (existing.case_defendant ?? null),
        subtotal, taxRate, taxAmount, total,
        amount_received !== undefined ? amount_received : (existing.amount_received ?? 0),
        tds_amount !== undefined ? tds_amount : (existing.tds_amount ?? 0),
        created_at || existing.created_at,
        req.params.id
      );
      if (line_items) {
        db.prepare('DELETE FROM line_items WHERE invoice_id = ?').run(req.params.id);
        const insertLineItem = db.prepare(
          'INSERT INTO line_items (invoice_id, description, hours, rate, amount) VALUES (?, ?, ?, ?, ?)'
        );
        for (const item of line_items as LineItem[]) {
          insertLineItem.run(req.params.id, item.description, item.hours || 0, item.rate || 0, item.amount);
        }
      }
      if (payments && Array.isArray(payments)) {
        replacePayments(req.params.id as string, payments);
      }
    });
    transaction();
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    const items = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id);
    res.json({ ...invoice, line_items: items });
  } catch (err: any) {
    console.error('Error updating invoice:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// PATCH update status
router.patch('/:id/status', (req: Request, res: Response) => {
  try {
    const { status, payments: paymentEntries } = req.body;
    const validStatuses = ['draft', 'sent', 'paid', 'unpaid', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }
    const existing = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Invoice not found' });

    const transaction = db.transaction(() => {
      db.prepare(
        "UPDATE invoices SET status = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(status, req.params.id);
      if (paymentEntries && Array.isArray(paymentEntries) && paymentEntries.length > 0) {
        replacePayments(req.params.id as string, paymentEntries);
      }
    });
    transaction();
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
    const paymentsResult = db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY date ASC').all(req.params.id);
    res.json({ ...(invoice as any), payments: paymentsResult });
  } catch (err: any) {
    console.error('Error updating invoice status:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// PUT update payments for an invoice
router.put('/:id/payments', (req: Request, res: Response) => {
  try {
    const existing = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Invoice not found' });
    const { payments: paymentEntries } = req.body;
    if (!paymentEntries || !Array.isArray(paymentEntries)) {
      return res.status(400).json({ error: 'payments array is required' });
    }
    const transaction = db.transaction(() => {
      replacePayments(req.params.id as string, paymentEntries);
    });
    transaction();
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
    const paymentsResult = db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY date ASC').all(req.params.id);
    res.json({ ...(invoice as any), payments: paymentsResult });
  } catch (err: any) {
    console.error('Error updating invoice payments:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// DELETE invoice
router.delete('/:id', (req: Request, res: Response) => {
  try {
    const result = db.prepare('DELETE FROM invoices WHERE id = ?').run(req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Invoice not found' });
    res.json({ message: 'Invoice deleted successfully' });
  } catch (err: any) {
    console.error('Error deleting invoice:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// GET preview PDF (inline, no copy saved)
router.get('/:id/pdf/preview', async (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id) as any[];
    const pdfBuffer = await generatePDF(invoice, lineItems);
    const feeMemoName = buildFeeMemoName(
      invoice.invoice_number,
      invoice.client_name || 'Client',
      invoice.date || ''
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${feeMemoName}.pdf"`);
    res.send(pdfBuffer);
  } catch (err: any) {
    console.error('Error generating invoice PDF preview:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// GET download PDF
router.get('/:id/pdf', async (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id) as any[];
    // Generate PDF
    const pdfBuffer = await generatePDF(invoice, lineItems);
    // Save redundant copy
    const feeMemoName = buildFeeMemoName(
      invoice.invoice_number,
      invoice.client_name || 'Client',
      invoice.date || ''
    );
    const fileName = `${feeMemoName}_${Date.now()}.pdf`;
    const filePath = path.join(COPIES_DIR, fileName);
    fs.writeFileSync(filePath, pdfBuffer);
    db.prepare(
      'INSERT INTO invoice_copies (invoice_id, file_type, file_name, file_path) VALUES (?, ?, ?, ?)'
    ).run(invoice.id, 'pdf', fileName, filePath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${feeMemoName}.pdf"`);
    res.send(pdfBuffer);
  } catch (err: any) {
    console.error('Error generating invoice PDF:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// GET download Excel
router.get('/:id/excel', async (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address, c.phone as client_phone
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id) as any[];
    const excelBuffer = await generateExcel(invoice, lineItems);
    // Save redundant copy
    const safeInvoiceNumber = invoice.invoice_number.replace(/[\/\\]/g, '-');
    const fileName = `${safeInvoiceNumber}_${Date.now()}.xlsx`;
    const filePath = path.join(COPIES_DIR, fileName);
    fs.writeFileSync(filePath, excelBuffer);
    db.prepare(
      'INSERT INTO invoice_copies (invoice_id, file_type, file_name, file_path) VALUES (?, ?, ?, ?)'
    ).run(invoice.id, 'xlsx', fileName, filePath);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoice_number}.xlsx"`);
    res.send(excelBuffer);
  } catch (err: any) {
    console.error('Error generating invoice Excel:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
// POST send invoice via email
router.post('/:id/send', async (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.address as client_address
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (!invoice.client_email) return res.status(400).json({ error: 'Client has no email address' });
    const lineItems = db.prepare('SELECT * FROM line_items WHERE invoice_id = ?').all(req.params.id) as any[];
    const pdfBuffer = await generatePDF(invoice, lineItems);
    const profile = getFirmProfile();
    const emailClient = profile.email_client || 'mailto';

    // Save PDF to temp for the mail client to pick up
    const pdfFilename = `${buildFeeMemoName(invoice.invoice_number, invoice.client_name || 'Client', invoice.date || '')}.pdf`;
    const tempPath = saveTempPDF(pdfBuffer, pdfFilename);

    // Compose the email in the user's chosen mail client
    const subject = `Fee Memo ${invoice.invoice_number} - ₹${invoice.total.toFixed(2)}`;
    const body = `Dear ${invoice.client_name},\n\nPlease find attached fee memo for ₹${invoice.total.toFixed(2)}.\n\nFee Memo Number: ${invoice.invoice_number}\nDate: ${invoice.date}\nAmount Due: ₹${invoice.total.toFixed(2)}\n\n`;

    const result = await composeEmail({
      to: invoice.client_email,
      subject,
      body,
      attachmentPath: tempPath,
      emailClient,
    });

    // Update status to sent
    db.prepare("UPDATE invoices SET status = 'sent', updated_at = datetime('now') WHERE id = ? AND status = 'draft'").run(req.params.id);
    res.json({ message: 'Email composed in mail client', method: result.method, autoAttached: result.autoAttached, triggerPdfDownload: result.triggerPdfDownload });
  } catch (err: any) {
    console.error('Error composing invoice email:', err);
    res.status(500).json({ error: 'Failed to open mail client' });
  }
});
// POST send payment reminder
router.post('/:id/remind', async (req: Request, res: Response) => {
  try {
    const invoice = db.prepare(`
      SELECT i.*, c.name as client_name, c.email as client_email
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = ?
    `).get(req.params.id) as any;
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (!invoice.client_email) return res.status(400).json({ error: 'Client has no email address' });

    // Quote the remaining balance, not the full memo total, once part-payments or TDS are recorded
    const received = invoice.amount_received || 0;
    const tds = invoice.tds_amount || 0;
    const balance = invoice.total - received - tds;
    if (balance <= 0.01) return res.status(400).json({ error: 'This memo has no outstanding balance' });

    const profile = getFirmProfile();
    const emailClient = profile.email_client || 'mailto';

    const details = [
      `Fee Memo Number: ${invoice.invoice_number}`,
      `Original Date: ${invoice.date}`,
    ];
    if (received > 0 || tds > 0) details.push(`Memo Amount: ₹${invoice.total.toFixed(2)}`);
    if (received > 0) details.push(`Received: ₹${received.toFixed(2)}`);
    if (tds > 0) details.push(`TDS Deducted: ₹${tds.toFixed(2)}`);
    details.push(`Amount Due: ₹${balance.toFixed(2)}`);

    const subject = `Payment Reminder: Fee Memo ${invoice.invoice_number} - ₹${balance.toFixed(2)}`;
    const body = `Dear ${invoice.client_name},\n\nI request you to kindly process payment of my pending fee memo.\n\nThe details of the pending fee memo are set out below:\n\n${details.join('\n')}\n\nPlease arrange payment at your earliest convenience. If you have already made the payment, please provide the payment details for updating my record.`;

    const result = await composeEmail({
      to: invoice.client_email,
      subject,
      body,
      emailClient,
    });

    res.json({ message: 'Reminder composed in mail client', method: result.method });
  } catch (err: any) {
    console.error('Error composing reminder email:', err);
    res.status(500).json({ error: 'Failed to open mail client' });
  }
});
export default router;