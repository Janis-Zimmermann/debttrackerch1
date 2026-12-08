export type Debt = {
  id: string
  created_by: string
  debtor_id: string
  creditor_id: string
  amount: number
  paid_amount: number
  currency: string
  description: string
  status: 'pending' | 'confirmed' | 'rejected' | 'paid'
  occurred_on: string
  created_at: string
  receipt_id?: string | null
}

export type Payment = {
  id: string
  debt_id: string
  paid_by: string
  amount: number
  note: string
  created_at: string
}

export type ExternalContact = {
  id: string
  owner_id: string
  name: string
  description: string
  created_at: string
}

export type PrivateExternalDebt = {
  id: string
  owner_id: string
  contact_id: string
  direction: 'owe' | 'owed'
  amount: number
  paid_amount: number
  currency: 'CHF'
  description: string
  occurred_on: string
  receipt_id: string | null
  status: 'open' | 'paid'
  created_at: string
}
