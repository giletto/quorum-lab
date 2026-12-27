// Package the single-entry Vite build for file:// use. Fail if the build ever
// gains extra chunks rather than silently shipping a partially offline viewer.
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { strict as assert } from 'node:assert'

const assets = await readdir('dist/assets')
assert.equal(assets.length, 2, 'Expected exactly one script and one stylesheet')
const js = assets.find((name) => name.endsWith('.js'))
const css = assets.find((name) => name.endsWith('.css'))
assert.ok(js && css)
const script = await readFile('dist/assets/' + js, 'utf8')
const styles = await readFile('dist/assets/' + css, 'utf8')
const license = await readFile('dist/OFL.txt', 'utf8')
const font = await readFile('dist/space.woff2', 'base64')
const html = await readFile('dist/index.html', 'utf8')
const portable = html
  .replace(
    /<script [^>]*src="\.\/assets\/[^"]+\.js"><\/script>/,
    () => '<script type="module">' + script.replace(/<\/script/gi, '<\\/script') + '</script>',
  )
  .replace(
    /<link [^>]*href="\.\/assets\/[^"]+\.css"\s*\/?>/,
    () =>
      '<style>/*' +
      license +
      '*/\n' +
      styles.replace(/(?:\.\.\/|\.\/|\/)space\.woff2/g, 'data:font/woff2;base64,' + font) +
      '</style>',
  )
assert.ok(portable.includes(font) && portable.includes('<script type="module">'))
assert.ok(!portable.includes('./assets/'))
await writeFile('dist/quorum-lab.html', portable)
