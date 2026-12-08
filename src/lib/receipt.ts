import { parseCents } from './installments.ts'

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

export type ReceiptOCRWord = {
  text: string
  confidence?: number
  bbox: { x0: number; y0: number; x1: number; y1: number }
}

type PositionedWord = ReceiptOCRWord & { start: number; end: number }
type ReceiptLine = { text: string; confidence: number; words?: PositionedWord[] }

const moneyAtEnd = /(?:\b(?:CHF|Fr\.?)\s*)?(-?(?:\d{1,3}(?:[ '’]\d{3})+|\d+)[.,]\d{2})(?:\s*(?:CHF|Fr\.?))?\s*$/i
const moneyLikeAtEnd = /(?:\b(?:CHF|Fr\.?)\s*)?([+-]?(?:\d{1,3}(?:[ '’]\d{3})+|\d+)(?:[.,]\d{1,2})?)(?:\s*(?:CHF|Fr\.?))?\s*$/i
const uncertainMoneyAtEnd = /(?:\b(?:CHF|Fr\.?)\s*)?[\d][\d '’]*[.,][\dOoIl]{1,2}(?:\s*(?:CHF|Fr\.?))?\s*$/i
const receiptTotals = /\b(?:total|grand total|gesamtbetrag|zwischensumme|summe|subtotal|sub[- ]?total|amount due|balance due|to pay|zu zahlen|endbetrag|total à payer|betrag)\b/i
const excludedLines = /\b(?:mwst|ust|vat|tax|mehrwertsteuer|steuer|visa|mastercard|twint|rückgeld|wechselgeld|change|bar bezahlt|kartenzahlung|payment|zahlungsart|cash|cashier|register|terminal|receipt|quittung|kassabon|kassenbon|invoice|beleg|thank(?:s| you)?|danke|merci|telefon|phone|adresse|address|www)\b|https?:\/\//i
const discounts = /\b(?:rabatt|rabais|discount|aktion|reduktion|gutschein|coupon)\b/i
const metadataLines = /\b(?:kasse|register|cashier|terminal|bon(?:nr|nummer)?|testbeleg|testreceipt|receipt|invoice|beleg(?:nr|nummer)?|barcode|ean|gtin|plu|artikelnummer|item\s*no|transaktion|transaction|kundennummer|customer|filiale|branch|tel\.?|telefon|phone|adresse|address|platz|postfach|postal|plz)\b|(?:strasse|straße|street|road|avenue)\b/i
const OCR_CONFIDENCE_THRESHOLD = 55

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

function cleanName(value: string): string {
  return value
    .replace(/(?:CHF|Fr\.?)\s*$/i, '')
    .replace(/^[\s:|>*·•]+|[\s*·-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function isPlausibleProductName(value: string): boolean {
  const name = cleanName(value)
  const letters = name.match(/[A-Za-zÀ-ÿ]/g)?.length ?? 0
  const wordCount = name.split(/\s+/).filter(Boolean).length
  return letters >= 2 && name.length <= 100 && wordCount <= 12
    && !excludedLines.test(name) && !metadataLines.test(name)
    && !/^(?:\+?[\d ()/.-]{7,}|\d{4,6}\s+[A-Za-zÀ-ÿ].*)$/.test(name)
    && !/^(?:https?:\/\/|www\.)/i.test(name)
}

function extractUnitAndName(prefix: string, lineAmount: number): { name: string; quantity: string; unitPriceCents: number | null } {
  let name = cleanName(prefix)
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

  const count = Number(quantity)
  if (explicitUnitCents !== null && count === 1 && Math.abs(lineAmount) > explicitUnitCents
      && Math.abs(lineAmount) % explicitUnitCents === 0) {
    quantity = String(Math.abs(lineAmount) / explicitUnitCents)
  }
  const unitPriceCents = explicitUnitCents ?? (count > 0 ? Math.round(Math.abs(lineAmount) / count) : null)
  return { name: cleanName(name), quantity, unitPriceCents }
}

function normalizedWord(text: string): string {
  return text.toLocaleLowerCase().replace(/[^a-z0-9]/g, '')
}

function overlapRatio(a: ReceiptOCRWord['bbox'], b: ReceiptOCRWord['bbox']): number {
  const width = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
  const height = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
  const intersection = width * height
  const areaA = Math.max(0, a.x1 - a.x0) * Math.max(0, a.y1 - a.y0)
  const areaB = Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0)
  const smallerArea = Math.min(areaA, areaB)
  return smallerArea ? intersection / smallerArea : 0
}

function deduplicateOCRWords(words: ReceiptOCRWord[]): ReceiptOCRWord[] {
  const result: ReceiptOCRWord[] = []
  for (const word of words) {
    if (!word.text.trim() || ![word.bbox.x0, word.bbox.y0, word.bbox.x1, word.bbox.y1].every(Number.isFinite)) continue
    const duplicateIndex = result.findIndex((previous) =>
      normalizedWord(previous.text) === normalizedWord(word.text) && overlapRatio(previous.bbox, word.bbox) >= 0.65)
    if (duplicateIndex < 0) result.push(word)
    else if ((word.confidence ?? 0) > (result[duplicateIndex].confidence ?? 0)) result[duplicateIndex] = word
  }
  return result
}

function verticalOverlapRatio(a: ReceiptOCRWord['bbox'], b: ReceiptOCRWord['bbox']): number {
  const overlap = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
  return overlap / Math.max(1, Math.min(a.y1 - a.y0, b.y1 - b.y0))
}

function sameVisualLine(words: ReceiptOCRWord[], next: ReceiptOCRWord): boolean {
  return words.some((word) => {
    const height = Math.max(word.bbox.y1 - word.bbox.y0, next.bbox.y1 - next.bbox.y0)
    const centerA = (word.bbox.y0 + word.bbox.y1) / 2
    const centerB = (next.bbox.y0 + next.bbox.y1) / 2
    return verticalOverlapRatio(word.bbox, next.bbox) >= 0.35 || Math.abs(centerA - centerB) <= height * 0.45
  })
}

function groupOCRWordsIntoLines(words: ReceiptOCRWord[]): ReceiptLine[] {
  const sorted = deduplicateOCRWords(words).sort((a, b) =>
    (a.bbox.y0 + a.bbox.y1) - (b.bbox.y0 + b.bbox.y1) || a.bbox.x0 - b.bbox.x0)
  const groups: ReceiptOCRWord[][] = []

  for (const word of sorted) {
    const group = groups.find((candidate) => sameVisualLine(candidate, word))
    if (group) group.push(word)
    else groups.push([word])
  }

  return groups
    .map((group) => {
      const positionedWords: PositionedWord[] = []
      let text = ''
      for (const word of group.sort((a, b) => a.bbox.x0 - b.bbox.x0)) {
        const content = word.text.trim()
        if (!content) continue
        if (text) text += ' '
        const start = text.length
        text += content
        positionedWords.push({ ...word, start, end: text.length })
      }
      const confidence = group.length
        ? group.reduce((sum, word) => sum + (word.confidence ?? 100), 0) / group.length
        : 0
      return { text, confidence, words: positionedWords }
    })
    .filter((line) => line.text)
}

function segmentConfidence(line: ReceiptLine, start: number, end: number): number {
  const words = line.words?.filter((word) => word.start < end && word.end > start)
  if (!words?.length) return line.confidence
  return words.reduce((sum, word) => sum + (word.confidence ?? 100), 0) / words.length
}

function priceIsRightAligned(line: ReceiptLine, priceStart: number): boolean {
  if (!line.words?.length) return true
  const nameWords = line.words.filter((word) => word.end <= priceStart)
  const priceWords = line.words.filter((word) => word.end > priceStart)
  if (!nameWords.length || !priceWords.length) return false
  const nameRight = Math.max(...nameWords.map((word) => word.bbox.x1))
  const priceLeft = Math.min(...priceWords.map((word) => word.bbox.x0))
  const lineLeft = Math.min(...line.words.map((word) => word.bbox.x0))
  const lineRight = Math.max(...line.words.map((word) => word.bbox.x1))
  const lineHeight = Math.max(...line.words.map((word) => word.bbox.y1 - word.bbox.y0))
  const lineWidth = Math.max(1, lineRight - lineLeft)
  return priceLeft >= nameRight - lineHeight * 0.2 && (priceLeft - lineLeft) / lineWidth >= 0.3
}

function isMetadataLine(line: string): boolean {
  return Boolean(parseSwissDate(line)) || excludedLines.test(line) || metadataLines.test(line)
    || /^\d{1,2}[:.]\d{2}(?:[:.]\d{2})?$/.test(line)
    || /^\+?[\d ()/.-]{7,}$/.test(line)
    || /^\d{4,6}\s+[A-Za-zÀ-ÿ]/.test(line)
}

function makeReviewItem(id: string, description: string): ReceiptItem {
  return {
    id,
    description: cleanName(description).slice(0, 100),
    quantity: '1',
    unitPriceCents: null,
    amountCents: null,
    selected: false,
    shareBasisPoints: null,
    kind: 'review',
  }
}

function analyzeLines(lines: ReceiptLine[]): ReceiptAnalysis {
  let merchantName = ''
  let purchasedOn = ''
  let totalCents: number | null = null
  let seenItem = false
  const items: ReceiptItem[] = []

  for (const [index, line] of lines.entries()) {
    const text = cleanName(line.text)
    if (!text) continue
    if (!purchasedOn) purchasedOn = parseSwissDate(text)

    const priceMatch = text.match(moneyAtEnd)
    const lineAmount = priceMatch ? signedCents(priceMatch[1]) : null
    if (receiptTotals.test(text)) {
      if (lineAmount !== null) totalCents = Math.abs(lineAmount)
      continue
    }
    if (isMetadataLine(text)) continue

    if (!merchantName && !seenItem && !priceMatch && !moneyLikeAtEnd.test(text) && !uncertainMoneyAtEnd.test(text)
        && isPlausibleProductName(text)) {
      merchantName = text.slice(0, 100)
      continue
    }

    if (priceMatch && lineAmount !== null) {
      const prefix = text.slice(0, priceMatch.index)
      const isDiscount = discounts.test(prefix)
      const parsed = extractUnitAndName(prefix, lineAmount)
      const description = isDiscount
        ? cleanName(prefix.replace(discounts, '')) || 'Rabatt'
        : parsed.name
      if (!isPlausibleProductName(description)) continue

      const priceStart = priceMatch.index ?? text.length
      const confidence = Math.min(
        line.confidence,
        segmentConfidence(line, 0, priceStart),
        segmentConfidence(line, priceStart, text.length),
      )
      const positionIsCertain = priceIsRightAligned(line, priceStart)
      const isCertain = confidence >= OCR_CONFIDENCE_THRESHOLD && positionIsCertain
        && lineAmount !== 0
      if (!isCertain) {
        items.push(makeReviewItem(`review-${index}`, description))
      } else {
        const amountCents = isDiscount ? -Math.abs(lineAmount) : lineAmount
        items.push({
          id: `line-${index}`,
          description,
          quantity: parsed.quantity,
          unitPriceCents: parsed.unitPriceCents,
          amountCents,
          selected: true,
          shareBasisPoints: null,
          kind: isDiscount ? 'discount' : 'product',
        })
      }
      seenItem = true
      continue
    }

    if ((!seenItem && !merchantName && !purchasedOn && !uncertainMoneyAtEnd.test(text))
        || !isPlausibleProductName(text)) continue
    const possiblePrice = moneyLikeAtEnd.exec(text) ?? uncertainMoneyAtEnd.exec(text)
    const description = possiblePrice ? text.slice(0, possiblePrice.index) : text
    if (isPlausibleProductName(description)) {
      items.push(makeReviewItem(`review-${index}`, description))
      seenItem = true
    }
  }

  return { merchantName, purchasedOn, totalCents, items }
}

export function analyzeReceipt(text: string): ReceiptAnalysis {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return analyzeLines(lines.map((line) => ({ text: line, confidence: 100 })))
}

export function analyzeReceiptWords(words: ReceiptOCRWord[], fallbackText = ''): ReceiptAnalysis {
  const lines = groupOCRWordsIntoLines(words)
  return lines.length ? analyzeLines(lines) : analyzeReceipt(fallbackText)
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

export function calculateSelectedShareAmounts(
  items: Pick<ReceiptItem, 'amountCents' | 'selected' | 'shareBasisPoints'>[],
  globalBasisPoints: number,
): number[] {
  const amounts = items.map((item) => item.selected && item.amountCents !== null
    ? calculateShareCents(item.amountCents, item.shareBasisPoints ?? globalBasisPoints)
    : 0)
  const rates = new Set(items
    .filter((item) => item.selected && item.amountCents !== null)
    .map((item) => item.shareBasisPoints ?? globalBasisPoints))

  if (rates.size !== 1) return amounts
  const rate = rates.values().next().value
  if (rate === undefined) return amounts
  const totalCents = items.reduce((sum, item) =>
    item.selected && item.amountCents !== null ? sum + item.amountCents : sum, 0)
  const adjustment = calculateShareCents(totalCents, rate) - amounts.reduce((sum, amount) => sum + amount, 0)
  if (!adjustment) return amounts

  const adjustmentIndex = items.reduce((bestIndex, item, index) => {
    if (!item.selected || item.amountCents === null) return bestIndex
    if (bestIndex < 0 || Math.abs(item.amountCents) > Math.abs(items[bestIndex].amountCents ?? 0)) return index
    return bestIndex
  }, -1)
  if (adjustmentIndex >= 0) amounts[adjustmentIndex] += adjustment
  return amounts
}
