import { NextResponse } from "next/server"
import prisma from "@/lib/prisma"
import { excludeCollectionAccounts } from "@/lib/collection-accounts"
import { getTotalSavingsBalance } from "@/lib/savings-totals"
import { sendReportEmail, generateReportHTML } from "@/lib/email"
import { withDbRetry } from "@/lib/db-retry"
import { sendFailureAlert } from "@/lib/alerts"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Monthly report (scheduled by vercel.json: 1st of the month, 18:10 UTC).
 *
 * Same shape and same auth contract as /api/cron/daily-report, but every
 * window is the current calendar month (Africa/Kampala SACCO month).
 * Writes to the audit trail so the schedule is observable from the admin UI.
 */
export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get("authorization")
    const cronSecret = process.env.CRON_SECRET
    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const now = new Date()
    // SACCO month runs in Africa/Kampala (UTC+3, no DST).
    const kampalaNow = new Date(now.toLocaleString("en-US", { timeZone: "Africa/Kampala" }))
    const startOfMonth = new Date(kampalaNow.getFullYear(), kampalaNow.getMonth(), 1)
    const endOfMonth = new Date(kampalaNow.getFullYear(), kampalaNow.getMonth() + 1, 1)

    const [
      totalMembers,
      newMembersThisMonth,
      depositsResult,
      withdrawalsResult,
      loanRepaymentsResult,
      totalSavingsResult,
      activeLoansCount,
      totalLoansResult,
      totalExpensesResult,
      recentTransactions,
      savingsLedgerThisMonth,
      loanRepaymentsThisMonth,
    ] = await withDbRetry(() =>
      Promise.all([
      // Bank accounts are not members - exclude them from the count.
      prisma.member.count({ where: excludeCollectionAccounts() }),
      prisma.member.count({
        where: { registrationDate: { gte: startOfMonth, lt: endOfMonth } },
      }),
      prisma.savingsLedger.aggregate({
        where: {
          transactionType: "Deposit",
          transactionDate: { gte: startOfMonth, lt: endOfMonth },
        },
        _sum: { amount: true },
      }),
      prisma.savingsLedger.aggregate({
        where: {
          transactionType: "Withdrawal",
          transactionDate: { gte: startOfMonth, lt: endOfMonth },
        },
        _sum: { amount: true },
      }),
      prisma.loanRepayment.aggregate({
        where: { paymentDate: { gte: startOfMonth, lt: endOfMonth } },
        _sum: { amountPaid: true },
      }),
      prisma.member.aggregate({ _sum: { shareValue: true } }),
      prisma.loanApplication.count({ where: { status: "Active" } }),
      prisma.loanApplication.aggregate({ where: { status: "Active" }, _sum: { loanAmount: true } }),
      prisma.journalLine.aggregate({
        where: { entry: { entryDate: { gte: startOfMonth, lt: endOfMonth } } },
        _sum: { credit: true },
      }),
      prisma.journalEntry.findMany({
        where: { entryDate: { gte: startOfMonth, lt: endOfMonth } },
        orderBy: { id: "desc" },
        take: 10,
      }),
      prisma.savingsLedger.findMany({
        where: { transactionDate: { gte: startOfMonth, lt: endOfMonth } },
        include: { member: { select: { farmerName: true, memberCode: true } } },
        orderBy: { id: "desc" },
      }),
      prisma.loanRepayment.findMany({
        where: { paymentDate: { gte: startOfMonth, lt: endOfMonth } },
        include: { loan: { select: { member: { select: { farmerName: true, memberCode: true } } } } },
        orderBy: { id: "desc" },
      }),
      ])
    )

    const deposits = depositsResult._sum.amount || 0
    const withdrawals = withdrawalsResult._sum.amount || 0
    const loanRepayments = loanRepaymentsResult._sum.amountPaid || 0
    const totalSavings = totalSavingsResult._sum.shareValue || 0
    const totalLoans = totalLoansResult._sum.loanAmount || 0
    const totalExpenses = totalExpensesResult._sum.credit || 0

    const formattedTransactions = recentTransactions.map((t) => ({
      type: t.description || "Transaction",
      description: `Entry #${t.id}`,
      amount: Math.abs(t.totalDebit || t.totalCredit || 0),
      date: t.entryDate.toISOString(),
    }))

    const memberTransactions: Array<{
      memberName: string
      memberCode: string
      type: string
      amount: number
    }> = [
      ...savingsLedgerThisMonth.map((t) => ({
        memberName: t.member?.farmerName || "Unknown",
        memberCode: t.member?.memberCode || "",
        type: t.transactionType,
        amount: t.amount,
      })),
      ...loanRepaymentsThisMonth.map((r) => ({
        memberName: r.loan?.member?.farmerName || "Unknown",
        memberCode: r.loan?.member?.memberCode || "",
        type: "Loan Repayment",
        amount: r.amountPaid,
      })),
    ]

    const monthName = kampalaNow.toLocaleDateString("en-UG", {
      month: "long",
      year: "numeric",
      timeZone: "Africa/Kampala",
    })

    const html = generateReportHTML({
      title: "Monthly Report",
      date: monthName,
      totalMembers,
      totalSavings,
      totalLoans,
      activeLoans: activeLoansCount,
      totalExpenses,
      newMembers: newMembersThisMonth,
      deposits,
      withdrawals,
      loanRepayments,
      recentTransactions: formattedTransactions,
      memberTransactions,
    })

    const result = await sendReportEmail(`KAFS Monthly Report – ${monthName}`, html)

    // The email is already out at this point. If the audit write fails we
    // must NOT throw: the outer catch would log a false failure.
    await withDbRetry(() =>
      prisma.auditTrail.create({
        data: {
          actionType: "SystemReport",
          description: `Monthly report sent${result.success ? "" : " (failed: " + result.error + ")"}`,
        },
      })
    ).catch((auditError) => {
      console.error("Monthly report sent, but audit write failed:", auditError)
    })

    // Rejected by the mail server is a silent failure too - Vercel sees a
    // 200, so alert explicitly.
    if (!result.success) {
      await sendFailureAlert({
        report: "Monthly report",
        error: result.error || "Mail server rejected the report",
        when: new Date().toISOString(),
      })
    }

    return NextResponse.json({
      message: result.success ? "Monthly report sent successfully" : "Failed to send report",
      details: result.success ? undefined : result.error,
      data: {
        totalMembers,
        newMembersThisMonth,
        deposits,
        withdrawals,
        loanRepayments,
        activeLoans: activeLoansCount,
        totalExpenses,
        membersWhoTransacted: memberTransactions.length,
      },
    })
  } catch (error) {
    console.error("Monthly report cron error:", error)
    await sendFailureAlert({
      report: "Monthly report",
      error,
      when: new Date().toISOString(),
    })
    await prisma.auditTrail
      .create({
        data: {
          actionType: "SystemReport",
          description: `Monthly report failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      })
      .catch(() => {})
    return NextResponse.json({ error: "Failed to generate monthly report" }, { status: 500 })
  }
}
