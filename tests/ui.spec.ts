import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { readTrace } from '../src/trace.ts'

async function uploadTrace(page: Page, buffer: Buffer) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Import' }).click()
  await (await chooser).setFiles({ name: 'replay.json', mimeType: 'application/json', buffer })
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('#current')).toHaveText('8.640s')
})

test('playing through a partition replaces only the conflicting suffix', async ({ page }) => {
  await expect(page.locator('#health')).toHaveText('Partitioned')
  await expect(page.locator('#target option')).toHaveText(['Leader E', 'Leader B'])
  await expect(page.locator('.pending').filter({ hasText: 'x=4' })).toHaveCount(1)
  await page.getByLabel('Playback speed').selectOption('4')
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.locator('#current')).toHaveText('12.500s')
  await expect(page.locator('#health')).toHaveText('Connected')
  await expect(page.locator('#target option')).toHaveText(['Leader E'])
  await expect(page.locator('#matrix .committed')).toHaveCount(20)
  await expect(page.locator('.committed').filter({ hasText: 'x=9' })).toHaveCount(5)
  await expect(page.locator('#matrix .pending')).toHaveCount(0)

  await page.getByLabel('Filter events').selectOption('sync')
  await expect(page.locator('#events button')).toHaveCount(1)
  await page.getByRole('button', { name: /Replaced conflicting log/ }).click()
  await expect(page.locator('#current')).toHaveText('10.497s')
})

test('switching scenarios clears stale leaders and rewinding disables writes', async ({ page }) => {
  const target = page.getByLabel('Send to leader')
  const write = page.getByRole('button', { name: 'Write', exact: true })
  await page.getByLabel('Scenario').selectOption({ label: 'Empty cluster' })
  await expect(target).toBeDisabled()
  await expect(page.locator('#target option')).toHaveText(['No leader'])
  await expect(write).toBeDisabled()
  await page.getByRole('button', { name: 'Step 100 milliseconds' }).click()
  await expect(page.locator('#current')).toHaveText('0.100s')
  await page.getByRole('slider').press('End')
  await expect(target).toHaveValue('B')
  await expect(write).toBeEnabled()
  await page.getByRole('button', { name: 'Rewind' }).click()
  await expect(target).toBeDisabled()
  await expect(write).toBeDisabled()
})

test('editing a branch, exporting and importing preserve the action order', async ({ page }) => {
  const value = 'count < 8 & status = "ready"'
  await page.getByRole('button', { name: /^E / }).click()
  await page.getByLabel('Write command').fill(value)
  await page.getByRole('button', { name: 'Write', exact: true }).click()
  await expect(page.locator('#branch')).toBeVisible()
  await expect(page.locator('#matrix .pending span').filter({ hasText: value })).toHaveCount(1)
  await page.getByRole('button', { name: 'Heal links' }).click()
  await expect(page.locator('#explain')).toContainText('Links restored')
  await page.getByRole('slider').press('End')
  await expect(page.locator('.committed span').filter({ hasText: value })).toHaveCount(5)

  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Save trace' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('quorum-42.json')
  const file = await readFile(await download.path())
  const trace = readTrace(JSON.parse(file.toString()))
  expect(trace.actions.slice(-2)).toEqual([
    { kind: 'write', at: 8640, node: 'E', value },
    { kind: 'heal', at: 8640 },
  ])
  expect(trace.actions.some((a) => a.at > 8640)).toBe(false)

  await page.getByRole('button', { name: 'Restore scenario' }).click()
  await expect(page.locator('#branch')).toBeHidden()
  await expect(page.locator('#matrix')).not.toContainText(value)
  await uploadTrace(page, file)
  await expect(page.getByLabel('Scenario')).toHaveValue('Imported trace')
  await expect(page.locator('#current')).toHaveText('0.000s')
  await expect(page.getByLabel('Send to leader')).toBeDisabled()
  await page.getByRole('slider').press('End')
  await expect(page.locator('.committed span').filter({ hasText: value })).toHaveCount(5)
})

test('invalid files leave the current timeline untouched', async ({ page }) => {
  await uploadTrace(page, Buffer.from('{'))
  await expect(page.locator('#notice')).toContainText('not valid JSON')
  const invalid = {
    version: 1,
    seed: 42,
    end: 2000,
    actions: [{ at: 0, kind: 'write', node: 'A', value: 'premature' }],
  }
  await uploadTrace(page, Buffer.from(JSON.stringify(invalid)))
  await expect(page.locator('#notice')).toContainText('cannot accept a write')
  await uploadTrace(page, Buffer.alloc(128 * 1024 + 1))
  await expect(page.locator('#notice')).toContainText('exceeds')
  await expect(page.getByLabel('Scenario')).toHaveValue('Conflicting writes')
  await expect(page.locator('#current')).toHaveText('8.640s')
  await expect(page.locator('#health')).toHaveText('Partitioned')
})

test('a zero-duration trace extends safely and the guide restores keyboard focus', async ({ page }) => {
  await uploadTrace(
    page,
    Buffer.from(
      JSON.stringify({
        version: 1,
        seed: 0,
        end: 0,
        actions: [{ at: 0, kind: 'stop', node: 'D' }],
      }),
    ),
  )
  await expect(page.getByLabel('Scenario')).toHaveValue('Imported trace')
  await expect(page.locator('#ticks i')).toHaveCSS('left', '0px')
  await page.getByRole('button', { name: 'Step 100 milliseconds' }).click()
  await expect(page.locator('#current')).toHaveText('0.100s')
  await expect(page.locator('#end')).toHaveText('10.000s')
  const guide = page.getByRole('button', { name: 'Guide', exact: true })
  await guide.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(guide).toBeFocused()
})

test.describe('narrow touchscreen', () => {
  test.use({
    viewport: { width: 360, height: 800 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  })

  test('node controls stay in view, touch changes state and motion respects preferences', async ({
    page,
  }) => {
    await page.evaluate(() => document.fonts.ready)
    await expect(page.locator('#map button')).toHaveCount(5)
    await expect(page.locator('#map i:visible')).toHaveCount(0)
    const node = page.getByRole('button', { name: /^A / })
    await node.tap()
    await expect(node).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Stop', exact: true }).tap()
    await expect(node).toHaveAccessibleName(/stopped/i)
    await page.getByRole('button', { name: 'Start', exact: true }).tap()
    await expect(node).toHaveAccessibleName(/follower/i)
    for (const width of [320, 360, 390, 768]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(page.locator('#case')).toHaveAccessibleName('Scenario')
      const overflow = await page.evaluate(() => {
        const issues: string[] = []
        if (document.documentElement.scrollWidth > innerWidth) issues.push('page')
        for (const el of document.querySelectorAll(
          '#map button, .actions button, #command > *, .playback > *',
        )) {
          const rect = el.getBoundingClientRect()
          const parent = el.parentElement!.getBoundingClientRect()
          if (rect.left < parent.left - 1 || rect.right > parent.right + 1 || rect.width < 24) {
            issues.push(el.id || el.textContent || el.tagName)
          }
        }
        return issues
      })
      expect(overflow, `viewport width ${width}`).toEqual([])
    }
  })
})
