import { parseCents } from './installments'

export type ReceiptItemKind = 'product' | 'discount' | 'review'

export type ReceiptItem = {
  id: string
  description: string
  quantity: string
  unitPriceCents: number | null
  amountCents: number | null
  selected: boolean
  shareBasisPoints: number | null
  kind: ReceiptItemKind
}

export type ReceiptAnalysis = {
  merchantName: string
  purchasedOn: string
  totalCents: number | null
  items: ReceiptItem[]
}

const moneyAtEnd = /(?:CHF\s*)?(-?(?:\d{1,3}(?:[ '’]\d{3})+|\d+)[.,]\d{2})\s*(?:CHF)?\s*$/i
const receiptTotals = /\b(total|gesamtbetrag|zwischensumme|zu zahlen|betrag|amount due|total à payer)\b/i
const excludedLines = /\b(mwst|ust|vat|tax|visa|mastercard|twint|rückgeld|change|bar bezahlt|kartenzahlung|payment|zahlungsart|kassabon|quittung|receipt)\b/i
const discounts = /\b(rabatt|rabais|discount|aktion|reduktion|gutschein)\b/i

function signedCents(value: string): number | null {
  const clean = value.trim().replace(/^\+/, '')
  const negative = clean.startsWith('-')
  const cents = parseCents(negative ? clean.slice(1) : clean)
  return cents === null ? null : negative ? -cents : cents
}

function parseSwissDate(text: string): string {
  const iso = text.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`
  const swiss = text.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{2,4})\b/)
  if (!swiss) return ''
  const year = Number(swiss[3]) < 100 ? 2000 + Number(swiss[3]) : Number(swiss[3])
  const month = Number(swiss[2])
  const day = Number(swiss[1])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return ''
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function extractUnitAndName(prefix: string, lineAmount: number): { name: string; quantity: string; unitPriceCents: number | null } {
  let name = prefix.trim().replace(/(?:CHF|Fr\.?)\s*$/i, '').trim()
  let quantity = '1'
  let explicitUnitCents: number | null = null
  const quantityAndUnit = name.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*[x×]\s*((?:CHF\s*)?(?:\d{1,3}(?:[ '’]\d{3})+|\d+)[.,]\d{2})\s*$/i)
  const leadingQuantity = name.match(/^(\d+(?:[.,]\d+)?)\s*[x×]\s*(.+)$/i)
  const trailingQuantity = name.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*[x×]\s*$/i)
  if (quantityAndUnit) {
    name = quantityAndUnit[1].trim()
    quantity = quantityAndUnit[2].replace(',', '.')
    explicitUnitCents = parseCents(quantityAndUnit[3].replace(/CHF/i, '').trim())
  } else if (leadingQuantity) {
    quantity = leadingQuantity[1].replace(',', '.')
    name = leadingQuantity[2].trim()
  } else if (trailingQuantity) {
    quantity = trailingQuantity[2].replace(',', '.')
    name = trailingQuantity[1].trim()
  }

  const unitAtEnd = name.match(/(?:CHF\s*)?((?:\d{1,3}(?:[ '’]\d{3})+|\d+)[.,]\d{2})\s*$/i)
  if (unitAtEnd) {
    explicitUnitCents = parseCents(unitAtEnd[1])
    name = name.slice(0, unitAtEnd.index).trim()
  }
  let count = Number(quantity)
  if (explicitUnitCents && count === 1 && Math.abs(lineAmount) > explicitUnitCents
      && Math.abs(lineAmount) % explicitUnitCents === 0) {
    count = Math.abs(lineAmount) / explicitUnitCents
    quantity = String(count)
  }
  const unitPriceCents = explicitUnitCents ?? (count > 0 ? Math.round(Math.abs(lineAmount) / count) : null)
  return {
    name: name.replace(/[\s*·-]+$/, '').trim(),
    quantity,
    unitPriceCents,
  }
}

export function analyzeReceipt(text: string): ReceiptAnalysis {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  let merchantName = ''
  let purchasedOn = ''
  let totalCents: number | null = null
  let seenItem = false
  const items: ReceiptItem[] = []

  for (const [index, line] of lines.entries()) {
    if (!purchasedOn) purchasedOn = parseSwissDate(line)
    const priceMatch = line.match(moneyAtEnd)
    const amountCents = priceMatch ? signedCents(priceMatch[1]) : null
    const isTotal = receiptTotals.test(line)

    if (isTotal && amountCents !== null) totalCents = Math.abs(amountCents)

    if (!merchantName && !priceMatch && !parseSwissDate(line) && !excludedLines.test(line) && /[A-Za-zÀ-ÿ]/.test(line)) {
      merchantName = line.slice(0, 100)
    }

    if (excludedLines.test(line) || isTotal) continue

    if (priceMatch && amountCents !== null) {
      const prefix = line.slice(0, priceMatch.index).trim()
      const isDiscount = discounts.test(prefix)
      const parsed = extractUnitAndName(prefix, amountCents)
      const signedAmount = isDiscount ? -Math.abs(amountCents) : amountCents
      if (parsed.name && signedAmount !== 0) {
        items.push({
          id: `line-${index}`,
          description: parsed.name,
          quantity: parsed.quantity,
          unitPriceCents: parsed.unitPriceCents,
          amountCents: signedAmount,
          selected: true,
          shareBasisPoints: null,
          kind: isDiscount ? 'discount' : 'product',
        })
        seenItem = true
        continue
      }
    }

    if (/\d+[.,]\d{2}/.test(line) && !excludedLines.test(line)) {
      items.push({
        id: `review-${index}`,
        description: line.slice(0, 140),
        quantity: '1',
        unitPriceCents: null,
        amountCents: null,
        selected: false,
        shareBasisPoints: null,
        kind: 'review',
      })
      seenItem = true
      continue
    }

    if (seenItem && /[A-Za-zÀ-ÿ]{2}/.test(line) && !excludedLines.test(line) && !parseSwissDate(line)) {
      items.push({
        id: `review-${index}`,
        description: line.slice(0, 140),
        quantity: '1',
        unitPriceCents: null,
        amountCents: null,
        selected: false,
        shareBasisPoints: null,
        kind: 'review',
      })
    }
  }

  return { merchantName, purchasedOn, totalCents, items }
}

export function parseReceiptItems(text: string): ReceiptItem[] {
  return analyzeReceipt(text).items
}

export function parseShareBasisPoints(value: string): number | null {
  const normalized = value.trim().replace(',', '.')
  if (!/^(?:\d{1,3})(?:\.\d{1,2})?$/.test(normalized)) return null
  const percent = Number(normalized)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  return Math.round(percent * 100)
}

export function formatSharePercent(basisPoints: number): string {
  return (basisPoints / 100).toFixed(basisPoints % 100 ? 2 : 0)
}

export function calculateShareCents(amountCents: number, basisPoints: number): number {
  if (!Number.isSafeInteger(amountCents) || !Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10000) {
    return 0
  }
  const amount = BigInt(Math.abs(amountCents))
  const numerator = amount * BigInt(basisPoints)
  const rounded = (numerator + 5000n) / 10000n
  const result = Number(amountCents < 0 ? -rounded : rounded)
  return Number.isSafeInteger(result) ? result : 0
}
