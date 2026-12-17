// Small post-processing for jsPDF output. PDF strings here are "binary strings":
// one character per byte, which is what jsPDF's doc.output() returns.

export const MAX_PDF_BYTES = 5 * 1024

export const pdfBytes = (pdf: string) => Uint8Array.from(pdf, c => c.charCodeAt(0) & 0xff)

export type PdfObject = { id: number; body: string }

/** Splits a jsPDF file into its objects (located through the xref table) and trailer. */
export function parsePdf(pdf: string) {
  const xrefAt = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf)?.[1])
  const table = /^xref\s+0 (\d+)\s+/.exec(pdf.slice(xrefAt))
  if (!table) throw new Error('Not a jsPDF file')
  const offsets = pdf.slice(xrefAt + table[0].length).split('\n').slice(0, Number(table[1]))
    .map((line, id) => ({ id, offset: Number(line.slice(0, 10)), used: line[17] === 'n' }))
    .filter(entry => entry.used)
    .sort((a, b) => a.offset - b.offset)
  const objects: PdfObject[] = offsets.map((entry, i) => {
    const chunk = pdf.slice(entry.offset, offsets[i + 1]?.offset ?? xrefAt)
    return { id: entry.id, body: chunk.slice(chunk.indexOf('obj') + 3, chunk.lastIndexOf('endobj')) }
  })
  return { header: pdf.slice(0, offsets[0].offset), objects, trailer: pdf.slice(pdf.indexOf('trailer', xrefAt)) }
}

/**
 * jsPDF always writes definitions for all 14 standard fonts (about 2KB), even
 * though an invoice uses two. Drops the unused ones and renumbers the objects.
 */
export function compactPdf(pdf: string, transform?: (objects: PdfObject[]) => PdfObject[]): string {
  const parsed = parsePdf(pdf)
  let objects = transform ? transform(parsed.objects) : parsed.objects

  // Invoices and receipts only draw Helvetica (F1) and Helvetica-Bold (F2).
  const unusedNames = new Set<string>()
  const unusedIds = new Set<number>()
  for (const { body } of objects) {
    for (const [, name, id] of body.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
      if (name === 'F1' || name === 'F2') continue
      unusedNames.add(name)
      unusedIds.add(Number(id))
    }
  }

  objects = objects
    .filter(object => !unusedIds.has(object.id))
    .map(object => object.body.includes('stream') ? object : {
      ...object,
      body: object.body.replace(/\/(F\d+) \d+ 0 R\n?/g, (ref, name: string) => unusedNames.has(name) ? '' : ref),
    })
    .sort((a, b) => a.id - b.id)

  const newId = new Map(objects.map((object, i) => [object.id, i + 1]))
  const renumber = (text: string) => text.replace(/\b(\d+) 0 R\b/g, (_, id: string) => `${newId.get(Number(id))} 0 R`)

  let out = parsed.header
  const offsets: number[] = []
  for (const object of objects) {
    const streamAt = object.body.indexOf('stream')
    const body = streamAt < 0
      ? renumber(object.body)
      : renumber(object.body.slice(0, streamAt)) + object.body.slice(streamAt)
    offsets.push(out.length)
    out += `${newId.get(object.id)} 0 obj${body}endobj\n`
  }
  const xrefAt = out.length
  const size = objects.length + 1
  out += `xref\n0 ${size}\n0000000000 65535 f \n`
  out += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  const trailer = renumber(parsed.trailer.slice(0, parsed.trailer.indexOf('startxref'))).replace(/\/Size \d+/, `/Size ${size}`)
  return `${out}${trailer}startxref\n${xrefAt}\n%%EOF`
}
