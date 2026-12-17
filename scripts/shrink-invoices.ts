/**
 * Shrinks invoice PDFs already stored in Supabase to 5KB. Each file is rewritten
 * at the same path, so saved invoice_pdf_url links keep working.
 *
 *   npx tsx scripts/shrink-invoices.ts            preview only, changes nothing
 *   npx tsx scripts/shrink-invoices.ts --apply    back up, then overwrite
 *
 * Needs VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env or .env.local.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { createClient } from '@supabase/supabase-js'
import dotenv from 'dotenv'
import sharp from 'sharp'
import { MAX_PDF_BYTES, compactPdf, pdfBytes, type PdfObject } from '../src/lib/compactPdf'

const BUCKET = 'invoices'
const FOLDER = 'invoices'
const BACKUP_DIR = 'invoice-backup'
// The logo is always drawn 20mm x 20mm. Any other picture is not a logo.
const LOGO_DRAW = /q\n56\.69\d* 0 0 56\.69\d* [\d.]+ [\d.]+ cm\n\/I\d+ Do\nQ\n?/g

const isImage = (object: PdfObject) => /\/Subtype\s*\/Image/.test(object.body)
const streamData = (body: string) => body.slice(body.indexOf('stream\n') + 7, body.lastIndexOf('\nendstream'))
const withStream = (dict: string, data: string) =>
  `${dict.replace(/\/Length \d+/, `/Length ${data.length}`)}stream\n${data}\nendstream\n`
const dictOf = (body: string) => body.slice(0, body.indexOf('stream\n'))
const binary = (data: Uint8Array) => Buffer.from(data).toString('latin1')

function compressText(object: PdfObject): PdfObject {
  if (!object.body.includes('stream\n') || object.body.includes('/Filter') || isImage(object)) return object
  const data = binary(deflateSync(pdfBytes(streamData(object.body)), { level: 9 }))
  const dict = dictOf(object.body).replace('<<', '<<\n/Filter /FlateDecode')
  return { ...object, body: withStream(dict, data) }
}

/** Returns the smaller PDF. Throws if the file is not one this app's invoice code made. */
export async function shrinkPdf(pdf: string): Promise<string> {
  let smallLogo: { data: string; width: number; height: number } | null = null
  let draws = 0
  let images: PdfObject[] = []

  compactPdf(pdf, objects => {
    images = objects.filter(o => isImage(o) && !/\/ColorSpace\s*\/DeviceGray/.test(o.body))
    for (const o of objects) {
      if (o.body.includes('stream\n') && !o.body.includes('/Filter') && !isImage(o)) {
        draws += streamData(o.body).match(LOGO_DRAW)?.length ?? 0
      }
    }
    return objects
  })

  if (images.length > 1 || draws !== images.length) throw new Error('unexpected pictures in file, left as is')
  if (images.length === 1) {
    if (!images[0].body.includes('/DCTDecode')) throw new Error('logo is not a JPEG, left as is')
    const { data, info } = await sharp(pdfBytes(streamData(images[0].body)))
      .resize(80, 80, { fit: 'inside' }).toColourspace('srgb').jpeg({ quality: 30 })
      .toBuffer({ resolveWithObject: true })
    smallLogo = { data: binary(data), width: info.width, height: info.height }
  }

  const rebuild = (withLogo: boolean) => compactPdf(pdf, objects => objects
    // drop transparency masks, and the logo itself when there is no room for it
    .filter(o => !(isImage(o) && /\/ColorSpace\s*\/DeviceGray/.test(o.body)) && (withLogo || !isImage(o)))
    .map(o => {
      if (isImage(o) && smallLogo) {
        const dict = dictOf(o.body)
          .replace(/\/Width \d+/, `/Width ${smallLogo.width}`)
          .replace(/\/Height \d+/, `/Height ${smallLogo.height}`)
          .replace(/\/SMask \d+ 0 R\n?/, '')
        return { ...o, body: withStream(dict, smallLogo.data) }
      }
      if (!withLogo) {
        if (o.body.includes('stream\n') && !o.body.includes('/Filter')) {
          return compressText({ ...o, body: withStream(dictOf(o.body), streamData(o.body).replace(LOGO_DRAW, '')) })
        }
        return { ...o, body: o.body.replace(/\/I\d+ \d+ 0 R\n?/g, '') }
      }
      return compressText(o)
    }))

  const result = rebuild(true)
  return result.length > MAX_PDF_BYTES && smallLogo ? rebuild(false) : result
}

async function main() {
  dotenv.config({ path: ['.env.local', '.env'], quiet: true })
  const url = process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Set VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local')
  const apply = process.argv.includes('--apply')
  const bucket = createClient(url, key, { auth: { persistSession: false } }).storage.from(BUCKET)

  const names: string[] = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await bucket.list(FOLDER, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } })
    if (error) throw error
    names.push(...data.map(f => f.name).filter(name => name.endsWith('.pdf')))
    if (data.length < 1000) break
  }
  console.log(`${names.length} PDFs found. ${apply ? 'Overwriting.' : 'Preview only, add --apply to change them.'}`)
  if (apply) await mkdir(BACKUP_DIR, { recursive: true })

  let shrunk = 0, alreadySmall = 0, stillLarge = 0, failed = 0
  for (const name of names) {
    try {
      const path = `${FOLDER}/${name}`
      const { data, error } = await bucket.download(path)
      if (error) throw error
      const original = Buffer.from(await data.arrayBuffer())
      if (original.length <= MAX_PDF_BYTES) { alreadySmall++; continue }
      const result = pdfBytes(await shrinkPdf(original.toString('latin1')))
      if (result.length >= original.length) { stillLarge++; continue }
      if (apply) {
        // 'wx' never overwrites an earlier backup, so the true original survives a rerun
        await writeFile(`${BACKUP_DIR}/${name}`, original, { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e })
        const upload = await bucket.upload(path, result, { upsert: true, contentType: 'application/pdf' })
        if (upload.error) throw upload.error
      }
      shrunk++
      if (result.length > MAX_PDF_BYTES) stillLarge++
      console.log(`${name}: ${original.length} -> ${result.length} bytes`)
    } catch (err) {
      failed++
      console.error(`${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  console.log(`${apply ? 'Shrunk' : 'Would shrink'}: ${shrunk}, already 5KB or less: ${alreadySmall}, over 5KB (long bills): ${stillLarge}, failed: ${failed}`)
  if (failed) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
