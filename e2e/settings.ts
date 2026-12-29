import type { Page } from '@playwright/test'

export async function openSettings(page: Page, name: '模型' | '插件' | '目录与权限' | '本机管理') {
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name, exact: true }).click()
}
