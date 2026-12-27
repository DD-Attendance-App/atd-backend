import PDFDocument from 'pdfkit'
import type { PayslipSnapshotV1 } from './payslip-snapshot.js'

const INR = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function monthName(m: number, y: number) {
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

export async function renderPayslipPdf(
  snap: PayslipSnapshotV1,
  logo?: Buffer | null,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 })
    const chunks: Buffer[] = []
    doc.on('data', c => chunks.push(c as Buffer))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const title = snap.company.legal_name || snap.company.name
    if (logo?.length) {
      try { doc.image(logo, 48, 40, { width: 56 }) } catch { /* ignore bad image */ }
    }
    doc.fontSize(18).font('Helvetica-Bold').text(title, logo?.length ? 112 : 48, 44, { align: 'left' })
    doc.fontSize(9).font('Helvetica').fillColor('#444')
    const lines = [
      snap.company.address,
      [snap.company.phone, snap.company.email].filter(Boolean).join(' · '),
      snap.company.tax_id ? `Tax ID: ${snap.company.tax_id}` : null,
    ].filter(Boolean) as string[]
    let y = 68
    for (const line of lines) {
      doc.text(line, 48, y, { width: 500 })
      y += 12
    }
    doc.fillColor('#000')

    if (!snap.is_official) {
      doc.save()
      doc.rotate(-35, { origin: [300, 400] })
      doc.fontSize(64).fillColor('#cccccc').opacity(0.35).text('DRAFT', 80, 320)
      doc.restore()
      doc.opacity(1).fillColor('#000')
    }

    doc.moveDown(2)
    doc.fontSize(14).font('Helvetica-Bold').text(
      snap.is_official ? 'Payslip' : 'Payslip (draft — not official)',
      48,
      Math.max(y + 16, 120),
    )
    doc.fontSize(10).font('Helvetica')
    doc.text(`Pay period: ${monthName(snap.period.month, snap.period.year)}`, 48)
    doc.text(`Employee: ${snap.employee.name} (${snap.employee.emp_code})`, 48)
    if (snap.employee.warehouse_label) doc.text(`Site: ${snap.employee.warehouse_label}`, 48)
    if (snap.employee.joining_date) doc.text(`Joining: ${snap.employee.joining_date}`, 48)
    const exit = snap.employee.last_working_day || snap.employee.exit_date
    if (exit) doc.text(`Last working day: ${exit}`, 48)

    doc.moveDown()
    section(doc, 'Attendance summary')
    row(doc, 'Working days (divisor)', String(snap.attendance.total_working_days))
    row(doc, 'Present', String(snap.attendance.present_days))
    row(doc, 'Absent', String(snap.attendance.absent_days))
    row(doc, 'Half days', String(snap.attendance.half_days))
    if (snap.attendance.extra_days) row(doc, 'Extra / OT days', String(snap.attendance.extra_days))

    doc.moveDown(0.5)
    section(doc, 'Earnings')
    row(doc, 'Base salary', INR(snap.earnings.base_salary))
    if (snap.earnings.overtime) row(doc, 'Overtime', INR(snap.earnings.overtime))
    if (snap.earnings.bonus_total !== snap.earnings.overtime) {
      if (snap.earnings.bonus_total) row(doc, 'Bonuses / allowances', INR(snap.earnings.bonus_total))
    }
    if (snap.earnings.extra_work) row(doc, 'Additional work', INR(snap.earnings.extra_work))
    row(doc, 'Gross earning', INR(snap.earnings.gross), true)

    doc.moveDown(0.5)
    section(doc, 'Deductions')
    if (snap.deductions.absent) row(doc, 'Absent', INR(snap.deductions.absent))
    if (snap.deductions.half_day) row(doc, 'Half day', INR(snap.deductions.half_day))
    if (snap.deductions.advances) row(doc, 'Salary advances', INR(snap.deductions.advances))
    if (snap.deductions.other) row(doc, 'Other deductions', INR(snap.deductions.other))

    if (snap.advances.length) {
      doc.moveDown(0.5)
      section(doc, 'Advances this month')
      for (const a of snap.advances.slice(0, 8)) {
        row(doc, a.date ?? '—', INR(a.amount))
      }
    }

    doc.moveDown(0.5)
    section(doc, 'Payment')
    row(doc, 'Net payable', INR(snap.payment.payable), true)
    row(doc, 'Paid', INR(snap.payment.paid))
    row(doc, 'Balance', INR(snap.payment.balance))
    row(doc, 'Status', snap.payment.status.toUpperCase())

    if (snap.company.footer_note) {
      doc.moveDown()
      doc.fontSize(8).fillColor('#666').text(snap.company.footer_note, 48, doc.y, { width: 500 })
    }
    if (snap.is_official && snap.frozen_at) {
      doc.fontSize(7).fillColor('#999')
        .text(`Generated from finalized payroll · ${snap.frozen_at.slice(0, 19)}Z`, 48, doc.page.height - 56, { width: 500 })
    }

    doc.end()
  })
}

function section(doc: InstanceType<typeof PDFDocument>, label: string) {
  doc.fontSize(11).font('Helvetica-Bold').fillColor('#111').text(label)
  doc.moveDown(0.25)
}

function row(doc: InstanceType<typeof PDFDocument>, left: string, right: string, bold = false) {
  const y = doc.y
  doc.fontSize(10).font(bold ? 'Helvetica-Bold' : 'Helvetica')
  doc.text(left, 48, y, { width: 280, continued: false })
  doc.text(right, 330, y, { width: 220, align: 'right' })
  doc.moveDown(0.15)
}