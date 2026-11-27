import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

test('opens a profile from the tool drawer and closes the drawer on an outside click', async ({ mainWindow: page }) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.set('app.privacy.policy_version', policyVersion)
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()

  const rail = page.getByRole('navigation', { name: 'Workspaces' })
  const signIn = page.getByRole('button', { name: 'Sign in to NOVA', exact: true })
  await signIn.click()
  await expect(page.locator('[data-studio-route="/settings/provider"]:visible')).toBeVisible()
  await rail.getByRole('button', { name: 'Home', exact: true }).click()
  const toggle = rail.getByRole('button', { name: 'All tools' })
  const directory = page.getByRole('region', { name: 'Tool directory' })
  await toggle.click()
  await directory.getByText('Account and shortcuts', { exact: true }).click()
  await directory.getByRole('button', { name: 'User', exact: true }).click()
  const account = page.getByLabel('Account menu', { exact: true })
  await expect(account).toBeVisible()
  await account.getByRole('button', { name: 'User Name', exact: false }).click()
  await expect(page.locator('[data-studio-route="/settings/profile"]:visible')).toBeVisible()

  await rail.getByRole('button', { name: 'Home', exact: true }).click()
  if (!(await directory.isVisible())) await toggle.click()
  await page.getByRole('textbox', { name: 'Chat draft' }).click()
  await expect(directory).toHaveCount(0)
})

test('a fresh profile can read the policy and reach the NOVA sign-in form', async ({ mainWindow: page }) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(() => window.api.preference.set('app.language', 'en-US'))
  await page.reload()

  const welcome = page.getByRole('heading', { name: 'Welcome to NOVA Studio' })
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(welcome.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) {
    await expect(page.frameLocator('iframe').locator('body')).not.toBeEmpty()
    await decline.click()
  }
  await expect(welcome).toBeVisible()
  await page.getByRole('button', { name: 'Privacy Policy', exact: true }).click()
  const policyDialog = page.getByRole('dialog', { name: 'Privacy Policy', exact: true })
  await expect(policyDialog.frameLocator('iframe').locator('body')).not.toBeEmpty()
  await policyDialog.getByRole('button', { name: 'Accept and Continue', exact: true }).click()
  await expect(policyDialog).toHaveCount(0)

  const policyAgreement = page.getByRole('checkbox', { name: /Privacy Policy/i })
  if (await policyAgreement.isVisible()) await policyAgreement.check()
  await page.getByRole('button', { name: 'Sign in with your NOVA account', exact: true }).click()
  const accept = page.getByRole('button', { name: 'Accept and Continue', exact: true })
  if (await accept.isVisible()) await accept.click()
  await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled()
})
