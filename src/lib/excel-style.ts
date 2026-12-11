import ExcelJS from 'exceljs'

export const COLORS = {
  titleBg: '0F172A',
  headerBg: '0F766E',
  headerFg: 'FFFFFF',
  altRow: 'F0FDFA',
  border: 'CBD5E1',
  money: '065F46',
  danger: '991B1B',
  muted: '64748B',
  white: 'FFFFFF',
}

const thin: Partial<ExcelJS.Border> = { style: 'thin', color: { argb: `FF${COLORS.border}` } }
export const thinBorder: Partial<ExcelJS.Borders> = {
  top: thin, left: thin, bottom: thin, right: thin,
}

export function styleTitle(cell: ExcelJS.Cell, cols: number) {
  cell.font = { bold: true, size: 16, color: { argb: `FF${COLORS.white}` }, name: 'Calibri' }
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.titleBg}` } }
  cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
  cell.border = thinBorder
  void cols
}

export function styleSubtitle(cell: ExcelJS.Cell) {
  cell.font = { size: 10, italic: true, color: { argb: `FF${COLORS.muted}` }, name: 'Calibri' }
  cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
}

export function styleHeaderRow(row: ExcelJS.Row) {
  row.height = 22
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true, size: 10, color: { argb: `FF${COLORS.headerFg}` }, name: 'Calibri' }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.headerBg}` } }
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    cell.border = thinBorder
  })
}

export function styleDataRow(row: ExcelJS.Row, alt: boolean) {
  row.height = 18
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { size: 10, name: 'Calibri' }
    cell.border = thinBorder
    cell.alignment = { vertical: 'middle' }
    if (alt) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.altRow}` } }
    }
  })
}

export function moneyCols(ws: ExcelJS.Worksheet, cols: number[], startRow: number, endRow: number) {
  for (let r = startRow; r <= endRow; r++) {
    for (const c of cols) {
      const cell = ws.getCell(r, c)
      cell.numFmt = '₹#,##0.00'
      cell.alignment = { ...cell.alignment, horizontal: 'right' }
      cell.font = { ...(cell.font ?? {}), color: { argb: `FF${COLORS.money}` }, bold: true, size: 10, name: 'Calibri' }
    }
  }
}

export function centerCols(ws: ExcelJS.Worksheet, cols: number[], startRow: number, endRow: number) {
  for (let r = startRow; r <= endRow; r++) {
    for (const c of cols) {
      const cell = ws.getCell(r, c)
      cell.alignment = { vertical: 'middle', horizontal: 'center' }
    }
  }
}

export function autoWidth(ws: ExcelJS.Worksheet, min = 8, max = 28) {
  ws.columns.forEach((col) => {
    let longest = min
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const v = cell.value
      const len = v == null ? 0 : String(typeof v === 'object' && v && 'text' in v ? (v as { text: string }).text : v).length
      if (len > longest) longest = len
    })
    col.width = Math.min(max, Math.max(min, longest + 2))
  })
}

export async function workbookBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}

export function addSheetHeader(ws: ExcelJS.Worksheet, title: string, subtitle: string, colCount: number) {
  ws.mergeCells(1, 1, 1, colCount)
  const titleCell = ws.getCell(1, 1)
  titleCell.value = title
  styleTitle(titleCell, colCount)
  ws.getRow(1).height = 28

  ws.mergeCells(2, 1, 2, colCount)
  const sub = ws.getCell(2, 1)
  sub.value = subtitle
  styleSubtitle(sub)
  ws.getRow(2).height = 18

  // blank spacer row
  ws.getRow(3).height = 8
}
