import type { Page } from '@playwright/test'

export async function openSettings(page: Page, name: '模型' | '插件' | '目录与权限' | '本机管理') {
  if (name === '模型') return page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '设置快捷菜单', exact: true }).click()
  await page
    .getByRole('dialog', { name: '设置快捷菜单', exact: true })
    .getByRole('button', { name, exact: true })
    .click()
}

export async function openTaskSettings(page: Page) {
  const summary = page.locator('.task-options > summary')
  await summary.waitFor()
  if (!(await summary.evaluate((el) => el.parentElement?.hasAttribute('open')))) await summary.click()
}
