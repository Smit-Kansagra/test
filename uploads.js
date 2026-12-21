import { timingSafeEqual } from 'node:crypto'
import { readdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export const directory = join(import.meta.dirname, 'received')
export const isUpload = name => typeof name === 'string' && /^[a-f0-9]{64}\.(jpg|png|pdf)$/.test(name)

export async function serveUploads(req, res, pathname, token, folder = directory) {
  res.setHeader('Cache-Control', 'private, no-store')
  const reject = status => {
    res.statusCode = status
    res.end()
  }
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return reject(404)
  const actual = Buffer.from(req.headers.authorization ?? '')
  const expected = Buffer.from('Bearer ' + token)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reject(401)
  const name = pathname.slice('/uploads/'.length)
  try {
    if (!name) {
      const files = await readdir(folder, { withFileTypes: true })
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify(files.filter(f => f.isFile() && isUpload(f.name)).map(f => f.name)))
    }
    if (!isUpload(name)) return reject(404)
    const file = await open(join(folder, name), 'r')
    try {
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Content-Length', (await file.stat()).size)
      await pipeline(file.createReadStream(), res)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (res.headersSent) return res.destroy()
    reject(error.code === 'ENOENT' ? 404 : 500)
  }
}
