/**
 * Build the committed icon set from `build/icon.svg`:
 *   build/icon.png       1024px master
 *   build/icon.ico       16/24/32/48/64/128/256px Windows icon
 *   docs/media/logo.png  512px README mark
 *   src/renderer/assets/logo.png  256px in-app mark
 *
 * Run with `npm run icons` after changing the SVG. The .ico entries are PNG
 * compressed, which Windows Vista+ and Electron both accept; keeping the
 * master SVG in the repo means the raster set is reproducible. Entries at
 * 32px and below come from `build/icon-small.svg`, the flat high-contrast
 * variant.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import sharp from 'sharp'

const root = process.cwd()
const svg = readFileSync(join(root, 'build', 'icon.svg'))
const smallSvg = readFileSync(join(root, 'build', 'icon-small.svg'))
const sizes = [16, 24, 32, 48, 64, 128, 256]

const out = (rel) => join(root, rel)
const ensure = (rel) => mkdirSync(dirname(out(rel)), { recursive: true })
const png = (size) =>
  sharp(size <= 32 ? smallSvg : svg)
    .resize(size, size, { fit: 'contain' })
    .png()
    .toBuffer()

/** ICO container with PNG-compressed entries (width/height 0 means 256). */
function ico(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(images.length, 4)

  const directory = Buffer.alloc(16 * images.length)
  let offset = header.length + directory.length
  images.forEach(({ size, data }, i) => {
    const at = i * 16
    directory.writeUInt8(size >= 256 ? 0 : size, at)
    directory.writeUInt8(size >= 256 ? 0 : size, at + 1)
    directory.writeUInt8(0, at + 2) // palette
    directory.writeUInt8(0, at + 3) // reserved
    directory.writeUInt16LE(1, at + 4) // color planes
    directory.writeUInt16LE(32, at + 6) // bits per pixel
    directory.writeUInt32LE(data.length, at + 8)
    directory.writeUInt32LE(offset, at + 12)
    offset += data.length
  })
  return Buffer.concat([header, directory, ...images.map((i) => i.data)])
}

ensure('build/icon.png')
ensure('build/icon.ico')
ensure('docs/media/logo.png')
ensure('src/renderer/assets/logo.png')

writeFileSync(out('build/icon.png'), await sharp(svg).resize(1024, 1024).png().toBuffer())
writeFileSync(out('docs/media/logo.png'), await sharp(svg).resize(512, 512).png().toBuffer())
writeFileSync(out('src/renderer/assets/logo.png'), await sharp(svg).resize(256, 256).png().toBuffer())

const images = []
for (const size of sizes) images.push({ size, data: await png(size) })
writeFileSync(out('build/icon.ico'), ico(images))
writeFileSync(out('docs/media/logo.svg'), svg)

console.log(`icon set: ${sizes.join(', ')} px -> build/icon.ico`)
