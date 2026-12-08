import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeReceipt, analyzeReceiptWords, calculateSelectedShareAmounts } from '../src/lib/receipt.ts'
import type { ReceiptOCRWord } from '../src/lib/receipt.ts'

const sampleReceipt = `TESTMARKT NIEDERURNEN
TESTBELEG - NICHT GUELTIG
08.12.2026 14:30

Mineralwasser             1.50
Sandwich                  6.90
Schokolade                2.80
Apfel                     0.80

TOTAL CHF                12.00

Danke fuer deinen Einkauf!`

test('extracts exactly the four products from the Swiss sample receipt', () => {
  const result = analyzeReceipt(sampleReceipt)
  assert.equal(result.items.length, 4)
  assert.deepEqual(result.items.map(({ description, amountCents }) => [description, amountCents]), [
    ['Mineralwasser', 150],
    ['Sandwich', 690],
    ['Schokolade', 280],
    ['Apfel', 80],
  ])
  assert.equal(result.totalCents, 1200)
  assert.equal(result.items.reduce((sum, item) => sum + (item.amountCents ?? 0), 0), 1200)
  assert.equal(result.items.every((item) => item.selected && item.kind === 'product'), true)
})

test('handles English receipt labels and excludes subtotal, tax and payment rows', () => {
  const result = analyzeReceipt(`CORNER SHOP
15/12/2026 10:30
Milk 4.95 CHF
Bread CHF 2.49
SUBTOTAL 7.44
VAT 0.60
TOTAL CHF 8.04
Card payment 8.04
Thank you for shopping`)
  assert.deepEqual(result.items.map(({ description, amountCents }) => [description, amountCents]), [
    ['Milk', 495],
    ['Bread', 249],
  ])
  assert.equal(result.totalCents, 804)
})

test('accepts German products, CHF prefixes and comma decimals', () => {
  const result = analyzeReceipt(`Musterladen
Milch 1,50
Käse CHF 4.95
Zwischensumme 6,45
Mehrwertsteuer 0,50
Summe CHF 6,95`)
  assert.deepEqual(result.items.map(({ amountCents }) => amountCents), [150, 495])
  assert.equal(result.totalCents, 695)
})

test('joins separated OCR words that share a receipt line', () => {
  const words: ReceiptOCRWord[] = [
    { text: 'Sparkling', confidence: 99, bbox: { x0: 10, y0: 10, x1: 82, y1: 22 } },
    { text: 'water', confidence: 98, bbox: { x0: 86, y0: 10, x1: 126, y1: 22 } },
    { text: '1.50', confidence: 99, bbox: { x0: 245, y0: 10, x1: 278, y1: 22 } },
  ]
  const result = analyzeReceiptWords(words)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].description, 'Sparkling water')
  assert.equal(result.items[0].amountCents, 150)
})

test('deduplicates overlapping OCR boxes but preserves repeated products on separate rows', () => {
  const words: ReceiptOCRWord[] = [
    { text: 'Tea', confidence: 93, bbox: { x0: 10, y0: 10, x1: 40, y1: 22 } },
    { text: 'Tea', confidence: 97, bbox: { x0: 10, y0: 10, x1: 40, y1: 22 } },
    { text: '2.50', confidence: 95, bbox: { x0: 240, y0: 10, x1: 276, y1: 22 } },
    { text: 'Tea', confidence: 93, bbox: { x0: 10, y0: 40, x1: 40, y1: 52 } },
    { text: '2.50', confidence: 95, bbox: { x0: 240, y0: 40, x1: 276, y1: 52 } },
  ]
  const result = analyzeReceiptWords(words)
  assert.equal(result.items.length, 2)
  assert.deepEqual(result.items.map((item) => item.amountCents), [250, 250])
  assert.notEqual(result.items[0].id, result.items[1].id)
})

test('sends low-confidence prices to review without inventing an amount', () => {
  const result = analyzeReceiptWords([
    { text: 'Milk', confidence: 98, bbox: { x0: 10, y0: 10, x1: 45, y1: 22 } },
    { text: '9.95', confidence: 20, bbox: { x0: 240, y0: 10, x1: 276, y1: 22 } },
  ])
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].kind, 'review')
  assert.equal(result.items[0].selected, false)
  assert.equal(result.items[0].amountCents, null)
})

test('keeps discounts as negative adjustments rather than products', () => {
  const result = analyzeReceipt(`Apfel 2.00
Rabatt -0.50
TOTAL 1.50`)
  assert.equal(result.items.length, 2)
  assert.deepEqual(result.items.map(({ kind, amountCents }) => [kind, amountCents]), [
    ['product', 200],
    ['discount', -50],
  ])
  assert.equal(result.totalCents, 150)
})

test('rounds global shares from the selected total and keeps item shares aligned', () => {
  const amounts = [150, 690, 280, 80]
  const shares = calculateSelectedShareAmounts(amounts.map((amountCents) => ({
    amountCents,
    selected: true,
    shareBasisPoints: null,
  })), 2500)
  assert.deepEqual(shares, [38, 172, 70, 20])
  assert.equal(shares.reduce((sum, amount) => sum + amount, 0), 300)
})

test('retains identical products bought on different text rows', () => {
  const result = analyzeReceipt(`Apfel 0.80
Apfel 0.80
TOTAL 1.60`)
  assert.equal(result.items.length, 2)
  assert.deepEqual(result.items.map((item) => item.description), ['Apfel', 'Apfel'])
})

test('marks missing and malformed prices for review without assigning a price', () => {
  const result = analyzeReceipt(`Milk 1.50
Bread
Butter 1.OO
TOTAL 1.50`)
  assert.equal(result.items.length, 3)
  assert.equal(result.items[0].amountCents, 150)
  assert.deepEqual(result.items.slice(1).map(({ kind, selected, amountCents }) =>
    [kind, selected, amountCents]), [
    ['review', false, null],
    ['review', false, null],
  ])
})

test('marks a price-less product for review before the first priced item', () => {
  const result = analyzeReceipt(`Shop Name
Bread
Milk 1.50
TOTAL 1.50`)
  assert.deepEqual(result.items.map(({ description, kind, selected, amountCents }) =>
    [description, kind, selected, amountCents]), [
    ['Bread', 'review', false, null],
    ['Milk', 'product', true, 150],
  ])
})

test('does not turn totals, business details or payment text into products', () => {
  const result = analyzeReceipt(`TESTMARKT
Hauptstrasse 12
8867 Niederurnen
Tel. 055 123 45 67
08.12.2026 14:30
Barcode: 1234567890123
TOTAL CHF 0.00
MWST 0.00
Kartenzahlung 0.00
Danke fuer Ihren Einkauf`)
  assert.deepEqual(result.items, [])
  assert.equal(result.totalCents, 0)
})
