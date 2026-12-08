export type InstallmentDraft = {
  sequence: number
  dueOn: string
  amountCents: number
}

export function parseCents(value: string): number | null {
  const normalized = value.trim().replace(/CHF/gi, '').replace(/[\s'’]/g, '').replace(',', '.')
  const match = normalized.match(/^(\d+)(?:\.(\d{1,2}))?$/)
  if (!match) return null
  const whole = Number(match[1])
  const fraction = Number((match[2] ?? '').padEnd(2, '0'))
  const cents = whole * 100 + fraction
  return Number.isSafeInteger(cents) ? cents : null
}

export function centsToDecimal(cents: number): string {
  const whole = Math.floor(cents / 100)
  const fraction = cents % 100
  return `${whole}.${fraction.toString().padStart(2, '0')}`
}

export function formatCents(cents: number): string {
  return new Intl.NumberFormat('de-CH', {
    style: 'currency',
    currency: 'CHF',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100)
}

export function calculateInstallments(
  totalCents: number,
  paidCents: number,
  model: 'fixed_amount' | 'fixed_term',
  amountCents: number,
  months: number,
  startDate: string,
  paymentDay: number,
): { monthlyCents: number; installments: InstallmentDraft[] } {
  const remaining = Math.max(0, totalCents - paidCents)
  if (remaining === 0) return { monthlyCents: 0, installments: [] }
  if (!Number.isInteger(paymentDay) || paymentDay < 1 || paymentDay > 31) {
    return { monthlyCents: 0, installments: [] }
  }
  if (model === 'fixed_term' && (!Number.isInteger(months) || months < 1 || months > 1200)) {
    return { monthlyCents: 0, installments: [] }
  }
  const monthlyCents = model === 'fixed_term'
    ? Math.ceil(remaining / months)
    : amountCents
  if (!Number.isInteger(monthlyCents) || monthlyCents <= 0 || (model === 'fixed_term' && (!Number.isInteger(months) || months < 1))) {
    return { monthlyCents: 0, installments: [] }
  }

  const [year, month, day] = startDate.split('-').map(Number)
  if (!year || !month || !day) return { monthlyCents, installments: [] }
  let monthIndex = year * 12 + month - 1
  const firstDue = dueDate(monthIndex, paymentDay)
  if (firstDue < startDate) monthIndex += 1
  const installments: InstallmentDraft[] = []
  let balance = remaining
  while (balance > 0) {
    if (installments.length >= 1200) return { monthlyCents, installments: [] }
    const dueOn = dueDate(monthIndex + installments.length, paymentDay)
    const amountCentsForMonth = Math.min(monthlyCents, balance)
    installments.push({ sequence: installments.length + 1, dueOn, amountCents: amountCentsForMonth })
    balance -= amountCentsForMonth
  }
  return { monthlyCents, installments }
}

function dueDate(monthIndex: number, paymentDay: number): string {
  const year = Math.floor(monthIndex / 12)
  const month = monthIndex % 12
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const day = Math.min(paymentDay, lastDay)
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}
