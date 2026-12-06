import { PrismaClient } from "@prisma/client"
import bcrypt from "bcryptjs"
import { randomBytes } from "crypto"

const prisma = new PrismaClient()

/**
 * Password for a user the seed is about to create for the first time.
 *
 * Set SEED_ADMIN_PASSWORD / SEED_CASHIER_PASSWORD / SEED_OFFICER_PASSWORD /
 * SEED_TREASURER_PASSWORD in the environment to choose it explicitly
 * (12+ characters). Otherwise a random one is generated and printed once, so
 * a fresh install is never left with a published default password.
 */
function seedPasswordFor(username: string): string {
  const envKey = `SEED_${username.toUpperCase()}_PASSWORD`
  const fromEnv = process.env[envKey]
  if (fromEnv && fromEnv.length >= 12) return fromEnv

  console.warn(
    `  ! ${envKey} is not set (or is under 12 characters) - using a generated password for "${username}".`
  )
  return randomBytes(18).toString("base64url")
}

async function main() {
  console.log("Seeding database...")

  // ── Users ──────────────────────────────────────────────
  // This repository is PUBLIC. The old seed shipped well-known default
  // passwords, i.e. a published working login for every SACCO that ran it.
  // Passwords now come from SEED_<USERNAME>_PASSWORD in the environment, and
  // are generated randomly when that is not set.
  // The upserts below keep `update: {}`, so re-seeding NEVER changes the
  // password of an account that already exists.
  const users = [
    { fullName: "Admin", username: "admin", role: "Admin" },
    { fullName: "Florence", username: "cashier", role: "Cashier" },
    { fullName: "Syrus", username: "officer", role: "LoansOfficer" },
    { fullName: "Ruth", username: "treasurer", role: "Treasurer" },
  ]

  for (const u of users) {
    const existing = await prisma.user.findUnique({
      where: { username: u.username },
    })
    if (existing) {
      console.log(`  ✓ User: ${u.username} (${u.role}) - already exists, password untouched`)
      continue
    }

    const password = seedPasswordFor(u.username)
    const hashed = await bcrypt.hash(password, 10)
    await prisma.user.create({
      data: {
        fullName: u.fullName,
        username: u.username,
        password: hashed,
        role: u.role,
        status: "Active",
      },
    })
    console.log(`  ✓ Created user: ${u.username} (${u.role})`)
    // Printed once, only for a brand-new account, so the operator can sign in.
    console.log(`      password: ${password}`)
  }

  // ── Account Types ──────────────────────────────────────
  const accountTypes = ["Savings", "Fixed Deposit", "Share"]
  for (const typeName of accountTypes) {
    await prisma.accountType.upsert({
      where: { typeName },
      update: {},
      create: { typeName, status: "Active" },
    })
    console.log(`  ✓ AccountType: ${typeName}`)
  }

  // ── App Settings ───────────────────────────────────────
  const settings: Record<string, string> = {
    sacco_name: "KATAHO FARMERS' SACCO",
    share_price: "10000",
    savings_interest_rate: "3",
    loan_interest_rate: "2.5",
    savings_interest_threshold: "500000",
    withdrawal_fee: "500",
    // EgoSMS Configuration
    // API credentials are deliberately absent - see the env block below.
    sms_provider: "EgoSMS",
    sms_sender_id: "KAFS",
    sms_base_url: "https://comms.egosms.co/api/v1/plain/",
    sms_enabled: "true",
    // Email Configuration (Gmail SMTP)
    email_host: "smtp.gmail.com",
    email_port: "465",
    email_user: "nobtechworld2@gmail.com",
    email_password: "",
    email_from: "nobtechworld2@gmail.com",
    email_enabled: "false",
    // Report Recipients
    report_recipients_to: "najunapacious@gmail.com,Paciousnajuna27@iCloud.com",
    report_recipients_cc: "bturinawe30@gmail.com,katahofarmerssacco@gmail.com,nobtechworld2@gmail.com",
    // Report Schedule
    report_daily_enabled: "true",
    report_weekly_enabled: "true",
    report_monthly_enabled: "true",
  }

  // EgoSMS credentials come from the environment only. This repo is public,
  // so a committed value is a leaked credential (the old seed shipped the
  // live API secret). When they are absent we simply skip those two keys -
  // the `update: {}` below means a re-seed never overwrites a value that is
  // already configured, so live SMS keeps working either way.
  const smsApiKey = process.env.SMS_API_KEY
  const smsApiSecret = process.env.SMS_API_SECRET
  if (smsApiKey && smsApiSecret) {
    settings.sms_api_key = smsApiKey
    settings.sms_api_secret = smsApiSecret
  } else {
    console.warn(
      "  ! SMS_API_KEY / SMS_API_SECRET not set - SMS credentials not seeded (configure them in the admin UI)."
    )
  }

  for (const [key, value] of Object.entries(settings)) {
    await prisma.appSetting.upsert({
      where: { settingKey: key },
      // Never overwrite existing values: a re-seed must not blank the
      // live SMTP password, email_enabled flag or report recipients.
      update: {},
      create: { settingKey: key, settingValue: value },
    })
  }
  console.log("  ✓ App Settings seeded (including EgoSMS + Email)")

  // ── Chart of Accounts ──────────────────────────────────
  const chartAccounts = [
    { accountCode: "1000", accountName: "Cash", accountType: "Asset" },
    { accountCode: "1010", accountName: "Bank", accountType: "Asset" },
    { accountCode: "1020", accountName: "Accounts Receivable", accountType: "Asset" },
    { accountCode: "2000", accountName: "Share Capital", accountType: "Liability" },
    { accountCode: "2010", accountName: "Retained Earnings", accountType: "Liability" },
    { accountCode: "3000", accountName: "Interest Income", accountType: "Revenue" },
    { accountCode: "3010", accountName: "Fee Income", accountType: "Revenue" },
    { accountCode: "4000", accountName: "Salaries Expense", accountType: "Expense" },
    { accountCode: "4010", accountName: "Rent Expense", accountType: "Expense" },
    { accountCode: "4020", accountName: "Utilities Expense", accountType: "Expense" },
  ]

  for (const a of chartAccounts) {
    await prisma.chartOfAccount.upsert({
      where: { accountCode: a.accountCode },
      update: {},
      create: { ...a, balance: 0, status: "Active" },
    })
  }
  console.log("  ✓ Chart of Accounts seeded")

  // ── SMS Templates ──────────────────────────────────────
  const smsTemplates = [
    {
      templateName: "Welcome",
      templateKey: "welcome",
      messageBody:
        "Dear {member_name}, welcome to KATAHO FARMERS' SACCO. Your member code is {member_code}. Thank you for joining us!",
    },
    {
      templateName: "Account Opening",
      templateKey: "account_opening",
      messageBody:
        "Dear {member_name}, your {account_type} account ({account_no}) has been opened successfully. Initial deposit: UGX {amount}. Welcome to KATAHO FARMERS' SACCO!",
    },
    {
      templateName: "Savings Deposit",
      templateKey: "savings_deposit",
      messageBody:
        "Dear {member_name}, your deposit of UGX {amount} has been processed successfully. New balance: UGX {balance}. Ref: {reference}.",
    },
    {
      templateName: "Savings Withdrawal",
      templateKey: "savings_withdrawal",
      messageBody:
        "Dear {member_name}, your withdrawal of UGX {amount} has been processed. New balance: UGX {balance}. Ref: {reference}.",
    },
    {
      templateName: "Loan Disbursement",
      templateKey: "loan_disbursement",
      messageBody:
        "Dear {member_name}, your loan of UGX {amount} ({loan_code}) has been disbursed. Monthly installment: UGX {installment}. Due: {due_date}.",
    },
    {
      templateName: "Loan Repayment",
      templateKey: "loan_repayment",
      messageBody:
        "Dear {member_name}, your loan repayment of UGX {amount} has been received. Outstanding balance: UGX {balance}. Ref: {reference}.",
    },
    {
      templateName: "Loan Approval",
      templateKey: "loan_approval",
      messageBody:
        "Dear {member_name}, your loan application ({application_code}) for UGX {amount} has been approved. Please visit the office for disbursement.",
    },
    {
      templateName: "Loan Rejection",
      templateKey: "loan_rejection",
      messageBody:
        "Dear {member_name}, your loan application ({application_code}) for UGX {amount} has been declined. Please contact the office for details.",
    },
    {
      templateName: "Share Purchase",
      templateKey: "share_purchase",
      messageBody:
        "Dear {member_name}, you have purchased {shares} shares at UGX {price} each. Total: UGX {amount}. Ref: {reference}.",
    },
    {
      templateName: "Fixed Deposit",
      templateKey: "fixed_deposit",
      messageBody:
        "Dear {member_name}, your fixed deposit of UGX {amount} for {period} months has been created. Maturity: {maturity_date}. Expected interest: UGX {interest}.",
    },
  ]

  for (const t of smsTemplates) {
    await prisma.smsTemplate.upsert({
      where: { templateKey: t.templateKey },
      update: { messageBody: t.messageBody, isActive: true },
      create: { ...t, isActive: true },
    })
  }
  console.log("  ✓ SMS Templates seeded (10 templates)")

  console.log("\nSeeding complete!")
}

main()
  .catch((e) => {
    console.error("Seed error:", e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
