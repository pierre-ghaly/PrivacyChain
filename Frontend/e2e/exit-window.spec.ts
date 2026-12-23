import { test, expect, type Page } from '@playwright/test';
import { installMockWallet } from './mock-wallet';

const ADMIN = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'; // account #0
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // account #1, registered and approved by the seed

async function connectWallet(page: Page) {
  await page.getByTestId('rk-connect-button').first().click();
  await page.getByText('E2E Test Wallet').click();
  await expect(page.getByTestId('rk-account-button').first()).toBeVisible({ timeout: 10_000 });
}

async function setWindowSeconds(adminPage: Page, seconds: string, shown: string) {
  await adminPage.getByPlaceholder('Window', { exact: true }).fill(seconds);
  await adminPage.locator('select').filter({ hasText: 'seconds' }).selectOption('seconds');
  await adminPage.getByRole('button', { name: 'Save Exit Policy' }).click();
  await expect(adminPage.getByText(`window ${shown}`)).toBeVisible({ timeout: 15_000 });
}

// The exit window, the private state while an exit is pending, cancelling, the nonce export and the admin's policy and gate cards.
test('exit window: pending state, cancel, nonce export and admin policy', async ({ browser }) => {
  test.setTimeout(150_000);
  const adminPage = await (await browser.newContext()).newPage();
  await installMockWallet(adminPage, ADMIN);
  const alicePage = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await installMockWallet(alicePage, ALICE);

  await test.step('admin sees the exit policy and the upgrade gate, and sets a window long enough to cancel in', async () => {
    await adminPage.goto('/admin');
    await connectWallet(adminPage);
    await adminPage.getByRole('button', { name: 'Platform Settings' }).click();
    await expect(adminPage.getByText('Exit Policy', { exact: true })).toBeVisible();
    await expect(adminPage.getByText('Upgrade Gate', { exact: true })).toBeVisible();
    await expect(adminPage.getByText('No upgrade has been announced.')).toBeVisible();
    await setWindowSeconds(adminPage, '60', '1 minute');
  });

  await test.step('alice schedules an exit and her account turns private', async () => {
    await alicePage.goto('/');
    await connectWallet(alicePage);
    await alicePage.getByRole('link', { name: 'Settings' }).click();
    await expect(alicePage.getByText(/cancellation window of 1 minute/)).toBeVisible({ timeout: 15_000 });
    await alicePage.getByPlaceholder('Confirm by typing your wallet address').fill(ALICE);
    await alicePage.getByRole('button', { name: 'Sign and Request Exit (Free)' }).click();
    await expect(alicePage.getByText('Exit scheduled.')).toBeVisible({ timeout: 20_000 });
    await expect(alicePage.getByText(/An exit is scheduled for/)).toBeVisible();
    await expect(alicePage.locator('input[type="checkbox"]').first()).toBeDisabled();
  });

  await test.step('alice cancels and her settings come back', async () => {
    await alicePage.getByRole('button', { name: 'Cancel Exit' }).click();
    await expect(alicePage.getByRole('button', { name: 'Sign and Request Exit (Free)' })).toBeVisible({ timeout: 20_000 });
    await expect(alicePage.locator('input[type="checkbox"]').first()).toBeEnabled();
    await expect(alicePage.getByText(/You have used 1 of 3 free cancellations/)).toBeVisible();
  });

  await test.step('alice exports her nonces as a file', async () => {
    const [download] = await Promise.all([
      alicePage.waitForEvent('download'),
      alicePage.getByRole('button', { name: 'Export Nonces' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^privacychain-nonces-.*\.json$/);
    await expect(alicePage.getByText(/Exported so far: [1-9]/)).toBeVisible({ timeout: 15_000 });
  });

  await test.step('admin restores the short demo window', async () => {
    await setWindowSeconds(adminPage, '8', '8 seconds');
  });
});

const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'; // account #2, registered and approved by the seed

// Recovery after an exit: the nonces exported before it reopen the registration data afterwards.
test('recovery: nonces exported before an exit reopen the data after it', async ({ browser }) => {
  test.setTimeout(150_000);
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await installMockWallet(page, BOB);
  await page.goto('/');
  await connectWallet(page);
  await page.getByRole('link', { name: 'Settings' }).click();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export Nonces' }).click(),
  ]);
  const file = test.info().outputPath('nonces.json');
  await download.saveAs(file);

  await page.getByPlaceholder('Confirm by typing your wallet address').fill(BOB);
  await page.getByRole('button', { name: 'Sign and Request Exit (Free)' }).click();
  await expect(page.getByText(/Your account has already exited/)).toBeVisible({ timeout: 90_000 });

  await page.locator('input[type="file"]').setInputFiles(file);
  await page.locator('select').filter({ hasText: 'USER_PII' }).selectOption('USER_PII');
  await page.getByRole('button', { name: 'Recover Data' }).click();
  await expect(page.locator('pre')).toContainText('realName', { timeout: 15_000 });
});
