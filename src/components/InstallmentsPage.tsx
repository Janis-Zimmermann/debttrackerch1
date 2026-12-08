import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  ArrowDownLeft, ArrowLeftRight, ArrowUpRight, CalendarDays, Check,
  ChevronLeft, ChevronRight, CircleCheck, CircleDollarSign, Clock3, Pause, Play,
  Plus, RotateCcw, ShieldCheck, X,
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import type { Debt, ExternalContact, PrivateExternalDebt } from '../lib/types'
import { calculateInstallments, centsToDecimal, formatCents, parseCents } from '../lib/installments'

type Plan = {
  id: string
  debt_id: string
  created_by: string
  model: 'fixed_amount' | 'fixed_term'
  status: 'pending' | 'active' | 'paused' | 'completed' | 'rejected'
  initial_paid_amount: number
  monthly_amount: number
  duration_months: number | null
  start_date: string
  payment_day: number
  end_date: string | null
  description: string
}

type ScheduleEntry = {
  id: string
  plan_id: string
  due_on: string
  amount: number
  paid_amount: number
  status: 'planned' | 'paid' | 'superseded'
}

type RatePayment = {
  id: string
  debt_id: string
  installment_plan_id: string | null
  installment_schedule_id: string | null
  amount: number
  note: string
  payment_type: 'initial' | 'scheduled' | 'extra' | null
  actual_paid_on: string | null
  created_at: string
  voided_at: string | null
  void_reason: string | null
}

type ChangeRequest = {
  id: string
  plan_id: string
  requested_by: string
  change_type: 'terms' | 'pause' | 'resume' | 'finish'
  requested_monthly_amount: number | null
  requested_duration_months: number | null
  status: 'pending' | 'accepted' | 'rejected'
}

type Friend = { id: string; name: string }
type PlanBundle = { plan: Plan; debt: Debt; entries: ScheduleEntry[]; payments: RatePayment[] }
type ExternalPlan = {
  id: string
  debt_id: string
  owner_id: string
  model: 'fixed_amount' | 'fixed_term'
  status: 'active' | 'paused' | 'completed'
  monthly_amount: number
  duration_months: number | null
  start_date: string
  payment_day: number
  end_date: string | null
  completion_reason: 'paid' | 'finished' | null
  description: string
}
type ExternalSchedule = ScheduleEntry
type ExternalPayment = {
  id: string
  plan_id: string
  schedule_id: string | null
  owner_id: string
  amount: number
  note: string
  payment_type: 'initial' | 'scheduled' | 'extra'
  actual_paid_on: string
  voided_at: string | null
  void_reason: string | null
  created_at: string
}
type ExternalPlanBundle = {
  plan: ExternalPlan
  debt: PrivateExternalDebt
  contactName: string
  entries: ExternalSchedule[]
  payments: ExternalPayment[]
}

const todayISO = () => {
  const date = new Date()
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset())
  return date.toISOString().slice(0, 10)
}

function cents(value: number | string | null | undefined): number {
  return parseCents(String(value ?? 0)) ?? 0
}

function localDate(isoDate: string): Date {
  return new Date(`${isoDate}T12:00:00`)
}

function displayDate(isoDate: string | null | undefined): string {
  if (!isoDate) return '–'
  return new Intl.DateTimeFormat('de-CH', { dateStyle: 'medium' }).format(localDate(isoDate))
}

function installmentStatus(entry: ScheduleEntry, plan: { status: Plan['status'] | ExternalPlan['status'] }): string {
  if (entry.status === 'paid') return 'Bezahlt'
  if (entry.status === 'superseded') return 'Ersetzt'
  if (plan.status !== 'active') return 'Geplant'
  if (entry.due_on < todayISO()) return 'Überfällig'
  if (entry.due_on === todayISO()) return 'Fällig'
  return 'Geplant'
}

export default function InstallmentsPage({ userId, friends, debts, externalContacts, privateExternalDebts }: {
  userId: string
  friends: Friend[]
  debts: Debt[]
  externalContacts: ExternalContact[]
  privateExternalDebts: PrivateExternalDebt[]
}) {
  const [bundles, setBundles] = useState<PlanBundle[]>([])
  const [externalBundles, setExternalBundles] = useState<ExternalPlanBundle[]>([])
  const [externalError, setExternalError] = useState('')
  const [selectedExternalPlanId, setSelectedExternalPlanId] = useState<string | null>(null)
  const [requests, setRequests] = useState<ChangeRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null)
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  })

  const reload = useCallback(async () => {
    if (!supabase) return
    const client = supabase
    const { data: plans, error: planError } = await client.from('installment_plans')
      .select('*').order('created_at', { ascending: false })
    setError('')
    if (planError) { setError(`Ratenpläne konnten nicht geladen werden: ${planError.message}`); setLoading(false); return }
    if (!plans?.length) { setBundles([]); setRequests([]); setLoading(false); return }
    const planIds = plans.map((plan) => plan.id)
    const debtIds = plans.map((plan) => plan.debt_id)
    const [debtsResult, scheduleResult, paymentResult, requestResult] = await Promise.all([
      client.from('debts').select('*').in('id', debtIds),
      client.from('installment_schedule').select('*').in('plan_id', planIds).order('due_on'),
      client.from('payments').select('id,debt_id,installment_plan_id,installment_schedule_id,amount,note,payment_type,actual_paid_on,created_at,voided_at,void_reason')
        .in('debt_id', debtIds).order('actual_paid_on', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false }),
      client.from('installment_change_requests').select('*').in('plan_id', planIds).order('created_at', { ascending: false }),
    ])
    const failure = debtsResult.error ?? scheduleResult.error ?? paymentResult.error ?? requestResult.error
    if (failure) {
      setError(`Ratenplan-Daten konnten nicht geladen werden: ${failure.message}`)
      setLoading(false)
      return
    }
    const debtsById = new Map((debtsResult.data ?? []).map((debt) => [debt.id, debt as Debt]))
    setBundles(plans.flatMap((plan) => {
      const debt = debtsById.get(plan.debt_id)
      return debt ? [{
        plan: plan as Plan,
        debt,
        entries: (scheduleResult.data ?? []).filter((entry) => entry.plan_id === plan.id) as ScheduleEntry[],
        payments: (paymentResult.data ?? []).filter((payment) => payment.debt_id === plan.debt_id) as RatePayment[],
      }] : []
    }))
    setRequests((requestResult.data ?? []) as ChangeRequest[])
    setLoading(false)
  }, [])

  const reloadExternal = useCallback(async () => {
    if (!supabase) return
    const client = supabase
    const { data: plans, error: plansError } = await client.from('external_installment_plans')
      .select('*').order('created_at', { ascending: false })
    if (plansError) { setExternalError(`Externe Ratenpläne konnten nicht geladen werden: ${plansError.message}`); return }
    if (!plans?.length) { setExternalBundles([]); setExternalError(''); return }
    const planIds = plans.map((plan) => plan.id)
    const debtIds = plans.map((plan) => plan.debt_id)
    const [debtsResult, scheduleResult, paymentsResult] = await Promise.all([
      client.from('private_external_debts').select('*').in('id', debtIds),
      client.from('external_installment_schedule').select('*').in('plan_id', planIds).order('due_on'),
      client.from('external_installment_payments').select('*').in('plan_id', planIds)
        .order('actual_paid_on', { ascending: false }).order('created_at', { ascending: false }),
    ])
    const failure = debtsResult.error ?? scheduleResult.error ?? paymentsResult.error
    if (failure) { setExternalError(`Externe Ratenplan-Daten konnten nicht geladen werden: ${failure.message}`); return }
    const debtsById = new Map((debtsResult.data ?? []).map((debt) => [debt.id, debt as PrivateExternalDebt]))
    setExternalBundles(plans.flatMap((plan) => {
      const debt = debtsById.get(plan.debt_id)
      if (!debt) return []
      return [{
        plan: plan as ExternalPlan,
        debt,
        contactName: externalContacts.find((contact) => contact.id === debt.contact_id)?.name ?? 'Externe Person',
        entries: (scheduleResult.data ?? []).filter((entry) => entry.plan_id === plan.id) as ExternalSchedule[],
        payments: (paymentsResult.data ?? []).filter((payment) => payment.plan_id === plan.id) as ExternalPayment[],
      }]
    }))
    setExternalError('')
  }, [externalContacts])

  useEffect(() => { void reload() }, [reload])
  useEffect(() => { void reloadExternal() }, [reloadExternal])
  useEffect(() => {
    if (!supabase) return
    const client = supabase
    const channel = client.channel(`installment-plans-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'installment_plans' }, () => { void reload() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'installment_schedule' }, () => { void reload() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'installment_change_requests' }, () => { void reload() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' }, () => { void reload() })
      .subscribe()
    return () => { void client.removeChannel(channel) }
  }, [reload, userId])
  useEffect(() => {
    if (!supabase) return
    const client = supabase
    const channel = client.channel(`external-installment-plans-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_installment_plans', filter: `owner_id=eq.${userId}` }, () => { void reloadExternal() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_installment_schedule' }, () => { void reloadExternal() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'external_installment_payments', filter: `owner_id=eq.${userId}` }, () => { void reloadExternal() })
      .subscribe()
    return () => { void client.removeChannel(channel) }
  }, [reloadExternal, userId])

  const notify = (message: string) => {
    setNotice(message)
    window.setTimeout(() => setNotice(''), 4500)
  }

  const createPlan = async (input: PlanInput) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    if (input.recipientType === 'external') {
      const { error: rpcError } = await supabase.rpc('create_external_installment_plan', {
        p_contact_id: input.externalContactId || null,
        p_existing_debt_id: input.existingExternalDebtId,
        p_contact_name: input.externalContactName.trim() || null,
        p_contact_description: input.externalContactDescription.trim(),
        p_direction: input.direction,
        p_total_amount: centsToDecimal(input.totalCents),
        p_initial_paid_amount: centsToDecimal(input.paidCents),
        p_model: input.model,
        p_monthly_amount: input.model === 'fixed_amount' ? centsToDecimal(input.monthlyCents) : null,
        p_duration_months: input.model === 'fixed_term' ? input.months : null,
        p_start_date: input.startDate,
        p_payment_day: input.paymentDay,
        p_description: input.description,
      })
      if (rpcError) return rpcError.message
      await reloadExternal()
      setCreateOpen(false)
      notify('Privater Ratenplan für den externen Kontakt erstellt.')
      return null
    }
    const { error: rpcError } = await supabase.rpc('create_installment_plan', {
      p_existing_debt_id: input.existingDebtId,
      p_other_user_id: input.friendId,
      p_direction: input.direction,
      p_total_amount: centsToDecimal(input.totalCents),
      p_initial_paid_amount: centsToDecimal(input.paidCents),
      p_model: input.model,
      p_monthly_amount: input.model === 'fixed_amount' ? centsToDecimal(input.monthlyCents) : null,
      p_duration_months: input.model === 'fixed_term' ? input.months : null,
      p_start_date: input.startDate,
      p_payment_day: input.paymentDay,
      p_description: input.description,
    })
    if (rpcError) return rpcError.message
    await reload()
    setCreateOpen(false)
    notify('Ratenplan erstellt. Er ist nach der Bestätigung der anderen Person aktiv.')
    return null
  }

  const pendingRequests = useMemo(() => requests.filter((request) => request.status === 'pending'), [requests])
  const dueEntries = useMemo(() => bundles.flatMap(({ plan, entries }) => entries
    .filter((entry) => entry.status !== 'superseded')
    .map((entry) => ({ ...entry, plan }))), [bundles])
  const externalDueEntries = useMemo(() => externalBundles.flatMap(({ plan, entries }) => entries
    .filter((entry) => entry.status !== 'superseded')
    .map((entry) => ({ ...entry, plan }))), [externalBundles])
  const calendarEntries = useMemo(() => [...dueEntries, ...externalDueEntries], [dueEntries, externalDueEntries])
  const selectedBundle = bundles.find((bundle) => bundle.plan.id === selectedPlanId) ?? null
  const selectedExternalBundle = externalBundles.find((bundle) => bundle.plan.id === selectedExternalPlanId) ?? null
  const eligibleDebts = debts.filter((debt) => ['confirmed', 'paid'].includes(debt.status)
    && (debt.debtor_id === userId || debt.creditor_id === userId)
    && !bundles.some((bundle) => bundle.plan.debt_id === debt.id && ['pending', 'active', 'paused'].includes(bundle.plan.status))
    && Number(debt.amount) > Number(debt.paid_amount))

  const respondPlan = async (planId: string, accept: boolean) => {
    if (!supabase) return
    const { error: rpcError } = await supabase.rpc('respond_to_installment_plan', { p_plan_id: planId, p_accept: accept })
    if (rpcError) notify(`Ratenplan konnte nicht beantwortet werden: ${rpcError.message}`)
    else { await reload(); notify(accept ? 'Ratenplan bestätigt.' : 'Ratenplan abgelehnt.') }
  }

  const cancelPlan = async (planId: string) => {
    if (!supabase || !window.confirm('Ausstehenden Ratenplan zurückziehen? Die Schuld bleibt unverändert bestehen.')) return
    const { error: rpcError } = await supabase.rpc('cancel_installment_plan', { p_plan_id: planId })
    if (rpcError) notify(`Ratenplan konnte nicht zurückgezogen werden: ${rpcError.message}`)
    else { await reload(); notify('Ratenplan zurückgezogen. Die Schuld bleibt bestehen.') }
  }

  const respondChange = async (requestId: string, accept: boolean) => {
    if (!supabase) return
    const { error: rpcError } = await supabase.rpc('respond_to_installment_change', { p_request_id: requestId, p_accept: accept })
    if (rpcError) notify(`Änderung konnte nicht beantwortet werden: ${rpcError.message}`)
    else { await reload(); notify(accept ? 'Änderung bestätigt.' : 'Änderung abgelehnt.') }
  }

  const requestChange = async (planId: string, type: ChangeRequest['change_type'], monthly: number | null, months: number | null) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    const { error: rpcError } = await supabase.rpc('request_installment_change', {
      p_plan_id: planId,
      p_change_type: type,
      p_monthly_amount: monthly === null ? null : centsToDecimal(monthly),
      p_duration_months: months,
    })
    if (rpcError) return rpcError.message
    await reload()
    notify('Änderung angefragt und wartet auf Bestätigung.')
    return null
  }

  const recordPayment = async (planId: string, amount: number, actualDate: string, note: string, scheduleId: string | null) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    const { error: rpcError } = await supabase.rpc('record_installment_payment', {
      p_plan_id: planId,
      p_amount: centsToDecimal(amount),
      p_actual_paid_on: actualDate,
      p_note: note,
      p_schedule_id: scheduleId,
      p_extra: scheduleId === null,
    })
    if (rpcError) return rpcError.message
    await reload()
    notify(scheduleId ? 'Rate als bezahlt erfasst.' : 'Sonderzahlung gespeichert; der Zahlungsplan wurde aktualisiert.')
    return null
  }

  const voidPayment = async (paymentId: string) => {
    if (!supabase) return
    const reason = window.prompt('Grund für die Korrektur dieser Zahlung:')
    if (!reason?.trim()) return
    const { error: rpcError } = await supabase.rpc('void_installment_payment', { p_payment_id: paymentId, p_reason: reason.trim() })
    if (rpcError) notify(`Zahlung konnte nicht korrigiert werden: ${rpcError.message}`)
    else { await reload(); notify('Zahlung storniert und im Verlauf dokumentiert.') }
  }

  const recordExternalPayment = async (planId: string, amount: number, actualDate: string, note: string, scheduleId: string | null) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    const { error: rpcError } = await supabase.rpc('record_external_installment_payment', {
      p_plan_id: planId,
      p_amount: centsToDecimal(amount),
      p_actual_paid_on: actualDate,
      p_note: note,
      p_schedule_id: scheduleId,
      p_extra: scheduleId === null,
    })
    if (rpcError) return rpcError.message
    await reloadExternal()
    notify(scheduleId ? 'Externe Rate als bezahlt erfasst.' : 'Sonderzahlung gespeichert und Zeitplan aktualisiert.')
    return null
  }

  const voidExternalPayment = async (paymentId: string) => {
    if (!supabase) return
    const reason = window.prompt('Grund für die Korrektur dieser Zahlung:')
    if (!reason?.trim()) return
    const { error: rpcError } = await supabase.rpc('void_external_installment_payment', {
      p_payment_id: paymentId,
      p_reason: reason.trim(),
    })
    if (rpcError) notify(`Zahlung konnte nicht korrigiert werden: ${rpcError.message}`)
    else { await reloadExternal(); notify('Zahlung storniert und im Zahlungsverlauf dokumentiert.') }
  }

  const updateExternalPlan = async (planId: string, action: 'pause' | 'resume' | 'finish' | 'terms', monthly: number | null, months: number | null) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    const { error: rpcError } = await supabase.rpc('update_external_installment_plan', {
      p_plan_id: planId,
      p_action: action,
      p_monthly_amount: monthly === null ? null : centsToDecimal(monthly),
      p_duration_months: months,
    })
    if (rpcError) return rpcError.message
    await reloadExternal()
    notify(action === 'terms' ? 'Privater Ratenplan aktualisiert.' : action === 'finish' ? 'Ratenplan abgeschlossen.' : action === 'pause' ? 'Ratenplan pausiert.' : 'Ratenplan fortgesetzt.')
    return null
  }

  return <div className="subpage installments-page">
    <div className="subpage-heading">
      <div><div className="eyebrow">PLANBAR UND TRANSPARENT</div><h1>Ratenzahlungen</h1><p>Behalte vereinbarte Monatsraten und den gemeinsamen Zahlungsverlauf im Blick.</p></div>
      <button className="button button-primary" onClick={() => setCreateOpen(true)}><Plus size={17} /> Ratenplan erstellen</button>
    </div>
    {error && <div className="installment-error" role="alert">{error}</div>}
    {externalError && <div className="installment-error" role="alert">{externalError} Führe für externe Kontakte die Migration <code>20261210000000_external_contacts_and_receipts.sql</code> aus.</div>}
    {pendingRequests.length > 0 && <section className="content-card pending-requests">
      <div className="section-heading"><div><h2>Änderungen zur Bestätigung</h2><p>Änderungen an gemeinsamen Ratenplänen benötigen die Zustimmung der anderen Person.</p></div></div>
      {pendingRequests.map((request) => {
        const bundle = bundles.find((item) => item.plan.id === request.plan_id)
        if (!bundle || request.requested_by === userId) return null
        const friendId = bundle.debt.debtor_id === userId ? bundle.debt.creditor_id : bundle.debt.debtor_id
        return <div className="installment-request-row" key={request.id}><div><strong>{friends.find((friend) => friend.id === friendId)?.name ?? 'Freund'} · {changeLabel(request)}</strong><small>{bundle.plan.description || 'Ratenplan'}</small></div><div><button className="accept-button" onClick={() => respondChange(request.id, true)}><Check size={14} /> Bestätigen</button><button className="reject-button" onClick={() => respondChange(request.id, false)}>Ablehnen</button></div></div>
      })}
    </section>}
    <section className="installment-summary">
      <SummaryCard icon={<CircleDollarSign size={19} />} label="Aktive Pläne" value={String(bundles.filter((item) => ['active', 'paused'].includes(item.plan.status)).length + externalBundles.filter((item) => ['active', 'paused'].includes(item.plan.status)).length)} />
      <SummaryCard icon={<CalendarDays size={19} />} label="Nächste Zahlung" value={displayDate([...dueEntries.filter((entry) => entry.status === 'planned' && entry.due_on >= todayISO()), ...externalDueEntries.filter((entry) => entry.status === 'planned' && entry.due_on >= todayISO())].sort((a, b) => a.due_on.localeCompare(b.due_on))[0]?.due_on)} />
      <SummaryCard icon={<ArrowLeftRight size={19} />} label="Offene Restschuld" value={formatCents(
        bundles.filter((item) => item.plan.status !== 'rejected').reduce((sum, item) => sum + Math.max(0, cents(item.debt.amount) - cents(item.debt.paid_amount)), 0)
        + externalBundles.reduce((sum, item) => sum + Math.max(0, cents(item.debt.amount) - cents(item.debt.paid_amount)), 0),
      )} />
    </section>
    {loading ? <div className="content-card installment-empty">Ratenpläne werden geladen …</div> : error && bundles.length === 0 ? <div className="content-card installment-empty">
      <div className="installment-empty-icon"><ShieldCheck size={23} /></div><h2>Ratenpläne nicht verfügbar</h2>
      <p>Prüfe die Fehlermeldung oben. Falls die Migration noch fehlt, führe <code>supabase/migrations/20261209000000_installment_plans.sql</code> einmal im Supabase SQL Editor aus.</p>
    </div> : bundles.length ? <div className="installment-layout">
      <div className="installment-cards">{bundles.map((bundle) => <PlanCard
        key={bundle.plan.id}
        bundle={bundle}
        userId={userId}
        friendName={friends.find((friend) => friend.id === (bundle.debt.debtor_id === userId ? bundle.debt.creditor_id : bundle.debt.debtor_id))?.name ?? 'Freund'}
        openDetails={() => setSelectedPlanId(bundle.plan.id)}
        onRespond={(accept) => respondPlan(bundle.plan.id, accept)}
        onCancel={() => cancelPlan(bundle.plan.id)}
      />)}</div>
      <InstallmentCalendar month={calendarMonth} setMonth={setCalendarMonth} entries={calendarEntries} />
    </div> : externalBundles.length === 0 ? <div className="content-card installment-empty">
      <div className="installment-empty-icon"><CalendarDays size={23} /></div><h2>Noch keine Ratenpläne</h2>
      <p>Erstelle einen neuen Plan oder wandle eine bestätigte Schuld in monatliche Raten um. Die Restschuld bleibt in deiner bestehenden Schuldenübersicht gezählt.</p>
      <button className="button button-primary" onClick={() => setCreateOpen(true)}><Plus size={16} /> Ersten Ratenplan erstellen</button>
    </div> : null}
    {externalBundles.length > 0 && <section className="external-plan-section"><div className="section-heading"><div><h2>Private Ratenpläne</h2><p>Nur für dich sichtbar – mit externen Personen oder Organisationen.</p></div></div><div className="installment-cards">{externalBundles.map((bundle) => <ExternalPlanCard key={bundle.plan.id} bundle={bundle} onOpen={() => setSelectedExternalPlanId(bundle.plan.id)} />)}</div>{bundles.length === 0 && <InstallmentCalendar month={calendarMonth} setMonth={setCalendarMonth} entries={calendarEntries} />}</section>}
    {createOpen && <PlanCreateModal friends={friends} externalContacts={externalContacts} externalDebts={privateExternalDebts.filter((debt) => debt.status === 'open' && !externalBundles.some((bundle) => bundle.plan.debt_id === debt.id))} eligibleDebts={eligibleDebts} userId={userId} onClose={() => setCreateOpen(false)} onSave={createPlan} />}
    {selectedBundle && <PlanDetailsModal
      bundle={selectedBundle}
      userId={userId}
      friendName={friends.find((friend) => friend.id === (selectedBundle.debt.debtor_id === userId ? selectedBundle.debt.creditor_id : selectedBundle.debt.debtor_id))?.name ?? 'Freund'}
      request={requests.find((request) => request.plan_id === selectedBundle.plan.id && request.status === 'pending')}
      onClose={() => setSelectedPlanId(null)}
      onPayment={recordPayment}
      onChange={requestChange}
      onRespondChange={respondChange}
      onVoidPayment={voidPayment}
    />}
    {selectedExternalBundle && <ExternalPlanDetailsModal
      bundle={selectedExternalBundle}
      onClose={() => setSelectedExternalPlanId(null)}
      onPayment={recordExternalPayment}
      onChange={updateExternalPlan}
      onVoidPayment={voidExternalPayment}
    />}
    {notice && <div className="toast" role="status">{notice}<button aria-label="Meldung schliessen" onClick={() => setNotice('')}><X size={15} /></button></div>}
  </div>
}

function SummaryCard({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return <article className="installment-summary-card"><span>{icon}</span><div><small>{label}</small><strong>{value}</strong></div></article>
}

function PlanCard({ bundle, userId, friendName, openDetails, onRespond, onCancel }: {
  bundle: PlanBundle
  userId: string
  friendName: string
  openDetails: () => void
  onRespond: (accept: boolean) => void
  onCancel: () => void
}) {
  const { plan, debt, entries } = bundle
  const total = cents(debt.amount)
  const paid = cents(debt.paid_amount)
  const remaining = Math.max(0, total - paid)
  const progress = total ? Math.min(100, Math.round(paid * 100 / total)) : 100
  const activeEntries = entries.filter((entry) => entry.status !== 'superseded')
  const next = activeEntries.find((entry) => entry.status !== 'paid' && entry.due_on >= todayISO())
    ?? activeEntries.find((entry) => entry.status !== 'paid')
  const remainingRates = activeEntries.filter((entry) => entry.status !== 'paid').length
  const owes = debt.debtor_id === userId
  return <article className="content-card plan-card">
    <div className="plan-card-top"><span className={`plan-person-avatar ${owes ? 'avatar-orange' : 'avatar-green'}`}>{friendName.slice(0, 1).toUpperCase()}</span><div><strong>{friendName}</strong><small>{plan.description || debt.description || 'Ratenplan'}</small></div><span className={`plan-status status-${plan.status}`}>{planLabel(plan.status)}</span></div>
    <div className="plan-card-amount"><div><small>Restschuld</small><strong>{formatCents(remaining)}</strong></div><div className="plan-rate"><small>Monatliche Rate</small><strong>{formatCents(cents(plan.monthly_amount))}</strong></div></div>
    <div className="plan-progress"><div><span>Bezahlt {formatCents(paid)} von {formatCents(total)}</span><strong>{progress}%</strong></div><div className="progress-track"><span style={{ width: `${progress}%` }} /></div></div>
    <div className="plan-meta"><span><CalendarDays size={14} /> Nächste Rate <strong>{displayDate(next?.due_on)}</strong></span><span><CircleCheck size={14} /> Noch <strong>{remainingRates}</strong> Raten</span></div>
    {plan.status === 'pending' && <div className="plan-pending-note"><Clock3 size={14} /> Wartet auf Bestätigung</div>}
    {plan.status === 'pending' && plan.created_by !== userId && <div className="plan-actions"><button className="accept-button" onClick={() => onRespond(true)}><Check size={14} /> Plan bestätigen</button><button className="reject-button" onClick={() => onRespond(false)}>Ablehnen</button></div>}
    {plan.status === 'pending' && plan.created_by === userId && <div className="plan-actions"><button className="reject-button" onClick={onCancel}>Plan zurückziehen</button></div>}
    <button className="plan-details-button" onClick={openDetails}>Zahlungsplan & Verlauf ansehen <span>→</span></button>
  </article>
}

function ExternalPlanCard({ bundle, onOpen }: { bundle: ExternalPlanBundle; onOpen: () => void }) {
  const { plan, debt, contactName, entries } = bundle
  const total = cents(debt.amount)
  const paid = cents(debt.paid_amount)
  const remaining = Math.max(0, total - paid)
  const progress = total ? Math.min(100, Math.round(paid * 100 / total)) : 100
  const activeEntries = entries.filter((entry) => entry.status !== 'superseded')
  const next = activeEntries.find((entry) => entry.status === 'planned' && entry.due_on >= todayISO())
    ?? activeEntries.find((entry) => entry.status === 'planned')
  const ratesLeft = activeEntries.filter((entry) => entry.status === 'planned').length
  const owes = debt.direction === 'owe'
  return <article className="content-card plan-card">
    <div className="plan-card-top"><span className={`plan-person-avatar ${owes ? 'avatar-orange' : 'avatar-green'}`}>{contactName.slice(0, 1).toUpperCase()}</span><div><strong>{contactName}</strong><small>{plan.description || debt.description || 'Privater Ratenplan'}</small></div><span className={`plan-status status-${plan.status}`}>{plan.status === 'active' ? 'Aktiv' : plan.status === 'paused' ? 'Pausiert' : 'Abgeschlossen'}</span></div>
    <div className="plan-card-amount"><div><small>Restschuld</small><strong>{formatCents(remaining)}</strong></div><div className="plan-rate"><small>Monatliche Rate</small><strong>{formatCents(cents(plan.monthly_amount))}</strong></div></div>
    <div className="plan-progress"><div><span>Bezahlt {formatCents(paid)} von {formatCents(total)}</span><strong>{progress}%</strong></div><div className="progress-track"><span style={{ width: `${progress}%` }} /></div></div>
    <div className="plan-meta"><span><CalendarDays size={14} /> Nächste Rate <strong>{displayDate(next?.due_on)}</strong></span><span><CircleCheck size={14} /> Noch <strong>{ratesLeft}</strong> Raten</span></div>
    <button className="plan-details-button" onClick={onOpen}>Zahlungsplan & Verlauf ansehen <span>→</span></button>
  </article>
}

function ExternalPlanDetailsModal({ bundle, onClose, onPayment, onChange, onVoidPayment }: {
  bundle: ExternalPlanBundle
  onClose: () => void
  onPayment: (planId: string, amount: number, actualDate: string, note: string, scheduleId: string | null) => Promise<string | null>
  onChange: (planId: string, action: 'pause' | 'resume' | 'finish' | 'terms', monthly: number | null, months: number | null) => Promise<string | null>
  onVoidPayment: (paymentId: string) => void
}) {
  const [paymentTarget, setPaymentTarget] = useState<ExternalSchedule | 'extra' | null>(null)
  const [termsOpen, setTermsOpen] = useState(false)
  const [actionError, setActionError] = useState('')
  const { plan, debt, contactName } = bundle
  const total = cents(debt.amount)
  const paid = cents(debt.paid_amount)
  const remaining = Math.max(0, total - paid)
  const submitPayment = async (amount: number, date: string, note: string) => {
    const failure = await onPayment(plan.id, amount, date, note, paymentTarget === 'extra' ? null : paymentTarget?.id ?? null)
    if (failure) setActionError(failure)
    else { setPaymentTarget(null); setActionError('') }
  }
  const action = async (next: 'pause' | 'resume' | 'finish') => {
    if (next === 'finish' && !window.confirm('Diesen privaten Ratenplan vorzeitig abschliessen? Die Restschuld bleibt dokumentiert.')) return
    const failure = await onChange(plan.id, next, null, null)
    if (failure) setActionError(failure)
  }
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="modal-card plan-detail-modal">
      <div className="modal-heading"><div><div className="eyebrow">PRIVATER RATENPLAN · {plan.status === 'active' ? 'AKTIV' : plan.status === 'paused' ? 'PAUSIERT' : 'ABGESCHLOSSEN'}</div><h2>{plan.description || debt.description || 'Ratenplan'}</h2><p>{contactName} · {debt.direction === 'owed' ? 'Mir wird geschuldet' : 'Ich schulde'} · Start {displayDate(plan.start_date)}</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
      <div className="plan-detail-stats"><div><small>Ursprüngliche Schuld</small><strong>{formatCents(total)}</strong></div><div><small>Bereits bezahlt</small><strong>{formatCents(paid)}</strong></div><div><small>Restschuld</small><strong>{formatCents(remaining)}</strong></div><div><small>Monatliche Rate</small><strong>{formatCents(cents(plan.monthly_amount))}</strong></div><div><small>Voraussichtlicher Abschluss</small><strong>{displayDate(plan.end_date)}</strong></div></div>
      {['active', 'paused'].includes(plan.status) && <div className="plan-management">
        <button className="button button-secondary" onClick={() => setTermsOpen((value) => !value)}><RotateCcw size={14} /> Rate/Laufzeit ändern</button>
        <button className="button button-secondary" onClick={() => void action(plan.status === 'active' ? 'pause' : 'resume')}>{plan.status === 'active' ? <><Pause size={14} /> Pausieren</> : <><Play size={14} /> Fortsetzen</>}</button>
        <button className="button button-secondary" onClick={() => void action('finish')}>Plan beenden</button>
        {plan.status === 'active' && remaining > 0 && <button className="button button-primary" onClick={() => setPaymentTarget('extra')}><Plus size={14} /> Sonderzahlung</button>}
      </div>}
      {termsOpen && <ExternalTermsForm plan={plan} onSubmit={async (monthly, months) => {
        const failure = await onChange(plan.id, 'terms', monthly, months)
        if (failure) setActionError(failure)
        else { setTermsOpen(false); setActionError('') }
      }} />}
      <div className="schedule-heading"><div><h3>Zahlungszeitplan</h3><p>Zukünftige Raten gelten nie automatisch als bezahlt.</p></div><span className="payment-day-label">Zahlungstag: {plan.payment_day}.</span></div>
      <div className="schedule-list">{bundle.entries.length ? [...bundle.entries].sort((a, b) => a.due_on.localeCompare(b.due_on)).map((entry) => {
        const status = installmentStatus(entry, plan)
        return <div className={`schedule-row schedule-${status.toLowerCase().replaceAll('ä', 'ae')}`} key={entry.id}>
          <div className="schedule-date"><span>{new Intl.DateTimeFormat('de-CH', { day: '2-digit', month: 'short' }).format(localDate(entry.due_on))}</span><small>{new Intl.DateTimeFormat('de-CH', { year: 'numeric' }).format(localDate(entry.due_on))}</small></div>
          <div className="schedule-row-info"><strong>{formatCents(cents(entry.amount))}</strong><small>{entry.paid_amount > 0 && entry.status !== 'paid' ? `${formatCents(cents(entry.paid_amount))} teilbezahlt · ` : ''}{status}</small></div>
          {entry.status === 'planned' && remaining > 0 && plan.status === 'active' && <button className="detail-button" onClick={() => setPaymentTarget(entry)}>Zahlung erfassen</button>}
          {entry.status === 'paid' && <CircleCheck size={17} className="schedule-paid-icon" />}
          {entry.status === 'superseded' && <span className="schedule-superseded">ersetzt</span>}
        </div>
      }) : <p className="no-payments">Keine geplanten Raten vorhanden.</p>}</div>
      <div className="payment-history"><h3>Zahlungsverlauf</h3>{bundle.payments.length ? bundle.payments.map((payment) => <div className={`payment-row ${payment.voided_at ? 'payment-voided' : ''}`} key={payment.id}><span className="payment-check">{payment.voided_at ? <X size={13} /> : <Check size={13} />}</span><div><strong>{formatCents(cents(payment.amount))} · {payment.payment_type === 'extra' ? 'Sonderzahlung' : payment.payment_type === 'initial' ? 'Bereits bezahlt' : 'Rate'}</strong><small>{displayDate(payment.actual_paid_on)}{payment.note ? ` · ${payment.note}` : ''}{payment.void_reason ? ` · Korrektur: ${payment.void_reason}` : ''}</small></div>{!payment.voided_at && <button className="detail-button" onClick={() => onVoidPayment(payment.id)}>Korrigieren</button>}</div>) : <p className="no-payments">Noch keine Zahlungen erfasst.</p>}</div>
      <div className="plan-detail-footer"><ShieldCheck size={14} /> Dieser Plan ist privat und nur für dein Konto sichtbar.</div>
      {actionError && <p className="form-error detail-error" role="alert">{actionError}</p>}
      {paymentTarget && <PaymentForm target={paymentTarget} debt={debt} onClose={() => setPaymentTarget(null)} onSubmit={submitPayment} />}
    </section>
  </div>
}

function ExternalTermsForm({ plan, onSubmit }: {
  plan: ExternalPlan
  onSubmit: (monthly: number | null, months: number | null) => Promise<void>
}) {
  const [error, setError] = useState('')
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    if (plan.model === 'fixed_amount') {
      const monthly = parseCents(String(values.get('monthly') ?? ''))
      if (!monthly) { setError('Gib eine gültige Monatsrate ein.'); return }
      await onSubmit(monthly, null)
    } else {
      const months = Number(values.get('months'))
      if (!Number.isInteger(months) || months < 1 || months > 1200) { setError('Die Laufzeit muss zwischen 1 und 1200 Monaten liegen.'); return }
      await onSubmit(null, months)
    }
  }
  return <form className="terms-form" onSubmit={handleSubmit}>
    {plan.model === 'fixed_amount'
      ? <label className="form-label">Neue Monatsrate<input name="monthly" inputMode="decimal" defaultValue={String(plan.monthly_amount)} required /></label>
      : <label className="form-label">Neue Laufzeit in Monaten<input name="months" type="number" min="1" max="1200" defaultValue={plan.duration_months ?? 1} required /></label>}
    <button className="button button-primary">Änderung speichern</button>{error && <small className="form-error">{error}</small>}
  </form>
}

function InstallmentCalendar({ month, setMonth, entries }: {
  month: string
  setMonth: (month: string) => void
  entries: ScheduleEntry[]
}) {
  const [yearText, monthText] = month.split('-')
  const year = Number(yearText)
  const monthNumber = Number(monthText)
  const firstDay = new Date(year, monthNumber - 1, 1).getDay()
  const leading = (firstDay + 6) % 7
  const monthLength = new Date(year, monthNumber, 0).getDate()
  const cells = [...Array(leading).fill(null), ...Array.from({ length: monthLength }, (_, index) => index + 1)]
  while (cells.length % 7) cells.push(null)
  const grouped = new Map<number, ScheduleEntry[]>()
  entries.filter((entry) => entry.status !== 'superseded' && entry.due_on.startsWith(month))
    .forEach((entry) => {
      const day = Number(entry.due_on.slice(8, 10))
      grouped.set(day, [...(grouped.get(day) ?? []), entry])
    })
  const monthLabel = new Intl.DateTimeFormat('de-CH', { month: 'long', year: 'numeric' }).format(new Date(year, monthNumber - 1, 1))
  const moveMonth = (amount: number) => {
    const next = new Date(year, monthNumber - 1 + amount, 1)
    setMonth(`${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`)
  }
  return <section className="content-card installment-calendar">
    <div className="section-heading"><div><h2>Ratenkalender</h2><p>Geplante und vergangene Zahlungstage</p></div></div>
    <div className="calendar-month"><button className="icon-button" aria-label="Vorheriger Monat" onClick={() => moveMonth(-1)}><ChevronLeft size={17} /></button><strong>{monthLabel}</strong><button className="icon-button" aria-label="Nächster Monat" onClick={() => moveMonth(1)}><ChevronRight size={17} /></button></div>
    <div className="calendar-grid">{['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map((day) => <span className="calendar-weekday" key={day}>{day}</span>)}{cells.map((day, index) => {
      const dayEntries = day ? grouped.get(day) ?? [] : []
      return <div className={`calendar-day ${dayEntries.length ? 'has-installment' : ''}`} key={`${month}-${index}`}><span>{day ?? ''}</span>{dayEntries.length > 0 && <small>{dayEntries.length > 1 ? `${dayEntries.length} Raten` : formatCents(cents(dayEntries[0].amount) - cents(dayEntries[0].paid_amount))}</small>}</div>
    })}</div>
    <div className="calendar-legend"><span><i className="legend-dot due-dot" /> Fällige Rate</span><span><i className="legend-dot paid-dot" /> Bezahlt</span></div>
    {entries.length === 0 && <p className="calendar-empty">Noch keine Raten im Kalender.</p>}
  </section>
}

function PlanDetailsModal({ bundle, userId, friendName, request, onClose, onPayment, onChange, onRespondChange, onVoidPayment }: {
  bundle: PlanBundle
  userId: string
  friendName: string
  request?: ChangeRequest
  onClose: () => void
  onPayment: (planId: string, amount: number, actualDate: string, note: string, scheduleId: string | null) => Promise<string | null>
  onChange: (planId: string, type: ChangeRequest['change_type'], monthly: number | null, months: number | null) => Promise<string | null>
  onRespondChange: (requestId: string, accept: boolean) => void
  onVoidPayment: (paymentId: string) => void
}) {
  const [paymentTarget, setPaymentTarget] = useState<ScheduleEntry | 'extra' | null>(null)
  const [termsOpen, setTermsOpen] = useState(false)
  const [actionError, setActionError] = useState('')
  const { plan, debt } = bundle
  const total = cents(debt.amount)
  const paid = cents(debt.paid_amount)
  const remaining = Math.max(0, total - paid)
  const friendOwesMe = debt.creditor_id === userId
  const proposal = (type: ChangeRequest['change_type']) => {
    void onChange(plan.id, type, null, null).then((error) => { if (error) setActionError(error) })
  }

  const submitPayment = async (amount: number, date: string, note: string) => {
    const result = await onPayment(plan.id, amount, date, note, paymentTarget === 'extra' ? null : paymentTarget?.id ?? null)
    if (result) setActionError(result)
    else { setPaymentTarget(null); setActionError('') }
  }

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="modal-card plan-detail-modal">
      <div className="modal-heading"><div><div className="eyebrow">RATENPLAN · {planLabel(plan.status).toUpperCase()}</div><h2>{plan.description || debt.description || 'Ratenplan'}</h2><p>{friendName} · {friendOwesMe ? 'Dir wird geschuldet' : 'Du schuldest'} · Start {displayDate(plan.start_date)}</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
      <div className="plan-detail-stats"><div><small>Ursprüngliche Schuld</small><strong>{formatCents(total)}</strong></div><div><small>Bereits bezahlt</small><strong>{formatCents(paid)}</strong></div><div><small>Restschuld</small><strong>{formatCents(remaining)}</strong></div><div><small>Monatliche Rate</small><strong>{formatCents(cents(plan.monthly_amount))}</strong></div><div><small>{plan.status === 'completed' ? 'Ratenplan abgeschlossen am' : 'Voraussichtlicher Abschluss'}</small><strong>{displayDate(plan.end_date)}</strong></div></div>
      {request && request.requested_by !== userId && <div className="plan-change-alert"><span>Die andere Person hat eine Änderung angefragt: <strong>{changeLabel(request)}</strong>.</span><div><button className="accept-button" onClick={() => onRespondChange(request.id, true)}>Bestätigen</button><button className="reject-button" onClick={() => onRespondChange(request.id, false)}>Ablehnen</button></div></div>}
      {plan.status === 'active' || plan.status === 'paused' ? <div className="plan-management">
        <button className="button button-secondary" onClick={() => setTermsOpen(!termsOpen)}><RotateCcw size={14} /> Rate/Laufzeit ändern</button>
        <button className="button button-secondary" onClick={() => proposal(plan.status === 'active' ? 'pause' : 'resume')}>{plan.status === 'active' ? <><Pause size={14} /> Pause beantragen</> : <><Play size={14} /> Fortsetzen beantragen</>}</button>
        <button className="button button-secondary" onClick={() => proposal('finish')}>Plan beenden</button>
        {plan.status === 'active' && remaining > 0 && <button className="button button-primary" onClick={() => setPaymentTarget('extra')}><Plus size={14} /> Sonderzahlung</button>}
      </div> : null}
      {termsOpen && <TermsForm plan={plan} onSubmit={async (monthly, months) => {
        const result = await onChange(plan.id, 'terms', monthly, months)
        if (result) setActionError(result)
        else { setTermsOpen(false); setActionError('') }
      }} />}
      <div className="schedule-heading"><div><h3>Zahlungszeitplan</h3><p>Geplante zukünftige Raten werden nicht als bezahlt verbucht.</p></div>{plan.status === 'active' && <span className="payment-day-label">Zahlungstag: {plan.payment_day}.</span>}</div>
      <div className="schedule-list">{bundle.entries.length ? [...bundle.entries].sort((a, b) => a.due_on.localeCompare(b.due_on)).map((entry) => {
        const status = installmentStatus(entry, plan)
        return <div className={`schedule-row schedule-${status.toLowerCase().replaceAll('ä', 'ae')}`} key={entry.id}>
          <div className="schedule-date"><span>{new Intl.DateTimeFormat('de-CH', { day: '2-digit', month: 'short' }).format(localDate(entry.due_on))}</span><small>{new Intl.DateTimeFormat('de-CH', { year: 'numeric' }).format(localDate(entry.due_on))}</small></div>
          <div className="schedule-row-info"><strong>{formatCents(cents(entry.amount))}</strong><small>{entry.paid_amount > 0 && entry.status !== 'paid' ? `${formatCents(cents(entry.paid_amount))} teilbezahlt · ` : ''}{status}</small></div>
          {entry.status === 'planned' && remaining > 0 && plan.status !== 'rejected' && plan.status !== 'completed' && <button className="detail-button" onClick={() => setPaymentTarget(entry)}>Zahlung erfassen</button>}
          {entry.status === 'paid' && <CircleCheck size={17} className="schedule-paid-icon" />}
          {entry.status === 'superseded' && <span className="schedule-superseded">ersetzt</span>}
        </div>
      }) : <p className="no-payments">Der Zeitplan wird nach der Bestätigung durch die andere Person erstellt.</p>}</div>
      <div className="payment-history"><h3>Zahlungsverlauf</h3>{bundle.payments.length ? bundle.payments.map((payment) => <div className={`payment-row ${payment.voided_at ? 'payment-voided' : ''}`} key={payment.id}><span className="payment-check">{payment.voided_at ? <X size={13} /> : <Check size={13} />}</span><div><strong>{formatCents(cents(payment.amount))} · {payment.payment_type === 'extra' ? 'Sonderzahlung' : payment.payment_type === 'initial' ? 'Bereits bezahlt' : payment.payment_type === 'scheduled' ? 'Rate' : 'Zahlung'}</strong><small>{displayDate(payment.actual_paid_on ?? payment.created_at.slice(0, 10))}{payment.note ? ` · ${payment.note}` : ''}{payment.void_reason ? ` · Korrektur: ${payment.void_reason}` : ''}</small></div>{!payment.voided_at && payment.installment_plan_id === plan.id && <button className="detail-button" onClick={() => onVoidPayment(payment.id)}>Korrigieren</button>}</div>) : <p className="no-payments">Noch keine Zahlungen erfasst.</p>}</div>
      <div className="plan-detail-footer"><ShieldCheck size={14} /> Änderungen am Ratenplan benötigen die Bestätigung der anderen Person.</div>
      {actionError && <p className="form-error detail-error">{actionError}</p>}
      {paymentTarget && <PaymentForm target={paymentTarget} debt={debt} onClose={() => setPaymentTarget(null)} onSubmit={submitPayment} />}
    </section>
  </div>
}

function PaymentForm({ target, debt, onClose, onSubmit }: {
  target: ScheduleEntry | 'extra'
  debt: Pick<Debt, 'amount' | 'paid_amount'>
  onClose: () => void
  onSubmit: (amount: number, date: string, note: string) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const remaining = Math.max(0, cents(debt.amount) - cents(debt.paid_amount))
  const scheduleRemaining = target === 'extra' ? remaining : Math.min(remaining, cents(target.amount) - cents(target.paid_amount))
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const amount = parseCents(String(values.get('amount') ?? ''))
    const actualDate = String(values.get('actualDate') ?? '')
    const note = String(values.get('note') ?? '').trim()
    if (amount === null || amount < 1 || amount > scheduleRemaining) { setError(`Gib einen Betrag bis ${formatCents(scheduleRemaining)} ein.`); return }
    if (!actualDate || actualDate > todayISO()) { setError('Das Zahlungsdatum darf nicht in der Zukunft liegen.'); return }
    setBusy(true); setError('')
    await onSubmit(amount, actualDate, note)
    setBusy(false)
  }
  return <div className="modal-backdrop payment-form-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <form className="modal-card rate-payment-modal" onSubmit={handleSubmit}>
      <div className="modal-heading"><div><div className="eyebrow">{target === 'extra' ? 'SONDERZAHLUNG' : `RATE · ${displayDate(target.due_on)}`}</div><h2>Zahlung bestätigen</h2><p>Die Zahlung wird manuell protokolliert.</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
      <label className="form-label">Betrag in CHF<input name="amount" inputMode="decimal" defaultValue={target === 'extra' ? '' : centsToDecimal(scheduleRemaining)} placeholder={`Max. ${formatCents(scheduleRemaining)}`} required /></label>
      <label className="form-label">Tatsächliches Zahlungsdatum<input name="actualDate" type="date" defaultValue={todayISO()} max={todayISO()} required /></label>
      <label className="form-label">Notiz (optional)<input name="note" maxLength={240} placeholder="Z. B. Teilzahlung per Twint" /></label>
      <div className="modal-foot"><button type="button" className="button button-secondary" onClick={onClose}>Abbrechen</button><button className="button button-primary" disabled={busy}>{busy ? 'Speichern …' : 'Zahlung speichern'}</button></div>
      {error && <p className="form-error">{error}</p>}
    </form>
  </div>
}

function TermsForm({ plan, onSubmit }: { plan: Plan; onSubmit: (monthly: number | null, months: number | null) => Promise<void> }) {
  const [error, setError] = useState('')
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    if (plan.model === 'fixed_amount') {
      const monthly = parseCents(String(values.get('monthly') ?? ''))
      if (!monthly) { setError('Gib eine gültige Monatsrate ein.'); return }
      await onSubmit(monthly, null)
    } else {
      const months = Number(values.get('months'))
      if (!Number.isInteger(months) || months < 1 || months > 1200) { setError('Die Laufzeit muss zwischen 1 und 1200 Monaten liegen.'); return }
      await onSubmit(null, months)
    }
  }
  return <form className="terms-form" onSubmit={handleSubmit}>
    {plan.model === 'fixed_amount'
      ? <label className="form-label">Neue Monatsrate<input name="monthly" inputMode="decimal" defaultValue={String(plan.monthly_amount)} required /></label>
      : <label className="form-label">Neue Laufzeit in Monaten<input name="months" type="number" min="1" max="1200" defaultValue={plan.duration_months ?? 1} required /></label>}
    <button className="button button-primary">Änderung zur Bestätigung senden</button>{error && <small className="form-error">{error}</small>}
  </form>
}

type PlanInput = {
  recipientType: 'friend' | 'external'
  existingDebtId: string | null
  existingExternalDebtId: string | null
  friendId: string
  externalContactId: string
  externalContactName: string
  externalContactDescription: string
  direction: 'owe' | 'owed'
  totalCents: number
  paidCents: number
  model: 'fixed_amount' | 'fixed_term'
  monthlyCents: number
  months: number
  startDate: string
  paymentDay: number
  description: string
}

function PlanCreateModal({ friends, externalContacts, externalDebts, eligibleDebts, userId, onClose, onSave }: {
  friends: Friend[]
  externalContacts: ExternalContact[]
  externalDebts: PrivateExternalDebt[]
  eligibleDebts: Debt[]
  userId: string
  onClose: () => void
  onSave: (input: PlanInput) => Promise<string | null>
}) {
  const [model, setModel] = useState<'fixed_amount' | 'fixed_term'>('fixed_amount')
  const [recipientType, setRecipientType] = useState<'friend' | 'external'>('friend')
  const [sourceDebtId, setSourceDebtId] = useState('')
  const [sourceExternalDebtId, setSourceExternalDebtId] = useState('')
  const [friendId, setFriendId] = useState('')
  const [externalContactId, setExternalContactId] = useState('')
  const [externalContactName, setExternalContactName] = useState('')
  const [externalContactDescription, setExternalContactDescription] = useState('')
  const [direction, setDirection] = useState<'owe' | 'owed'>('owed')
  const [total, setTotal] = useState('')
  const [paid, setPaid] = useState('0.00')
  const [monthly, setMonthly] = useState('')
  const [months, setMonths] = useState('12')
  const [startDate, setStartDate] = useState(todayISO())
  const [paymentDay, setPaymentDay] = useState('1')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sourceDebt = eligibleDebts.find((debt) => debt.id === sourceDebtId)
  const sourceExternalDebt = externalDebts.find((debt) => debt.id === sourceExternalDebtId)
  const remainingCents = Math.max(0, (parseCents(total) ?? 0) - (parseCents(paid) ?? 0))
  const computed = calculateInstallments(
    parseCents(total) ?? 0,
    parseCents(paid) ?? 0,
    model,
    parseCents(monthly) ?? 0,
    Number(months),
    startDate,
    Number(paymentDay),
  )

  const selectSource = (id: string) => {
    setSourceDebtId(id)
    const debt = eligibleDebts.find((entry) => entry.id === id)
    if (!debt) return
    const otherId = debt.debtor_id === userId ? debt.creditor_id : debt.debtor_id
    setFriendId(otherId)
    setDirection(debt.debtor_id === userId ? 'owe' : 'owed')
    setTotal(centsToDecimal(cents(debt.amount)))
    setPaid(centsToDecimal(cents(debt.paid_amount)))
    setDescription(debt.description)
  }
  const selectExternalSource = (id: string) => {
    setSourceExternalDebtId(id)
    const debt = externalDebts.find((entry) => entry.id === id)
    if (!debt) return
    const contact = externalContacts.find((entry) => entry.id === debt.contact_id)
    setExternalContactId(debt.contact_id)
    setExternalContactName(contact?.name ?? '')
    setExternalContactDescription(contact?.description ?? '')
    setDirection(debt.direction)
    setTotal(centsToDecimal(cents(debt.amount)))
    setPaid(centsToDecimal(cents(debt.paid_amount)))
    setDescription(debt.description)
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const totalCents = parseCents(total)
    const paidCents = parseCents(paid)
    const monthlyCents = parseCents(monthly)
    const runMonths = Number(months)
    const day = Number(paymentDay)
    const hasRecipient = recipientType === 'friend' ? Boolean(friendId) : Boolean(externalContactId || externalContactName.trim())
    if (!hasRecipient || totalCents === null || paidCents === null || totalCents <= 0 || paidCents >= totalCents) {
      setError('Prüfe Person, Gesamtschuld und bereits bezahlten Betrag.'); return
    }
    if (remainingCents > 0 && model === 'fixed_amount' && (!monthlyCents || monthlyCents < 1)) {
      setError('Die Monatsrate muss mindestens CHF 0.01 betragen.'); return
    }
    if (remainingCents > 0 && model === 'fixed_term' && (!Number.isInteger(runMonths) || runMonths < 1 || runMonths > 1200)) {
      setError('Die Laufzeit muss zwischen 1 und 1200 Monaten liegen.'); return
    }
    if (day < 1 || day > 31) { setError('Der Zahlungstag muss zwischen 1 und 31 liegen.'); return }
    if (remainingCents > 0 && (computed.installments.length === 0 || computed.installments.length > 1200)) {
      setError('Bitte prüfe Rate und Laufzeit (maximal 1200 Monatsraten).'); return
    }
    setBusy(true); setError('')
    const failure = await onSave({
      recipientType,
      existingDebtId: sourceDebtId || null,
      existingExternalDebtId: sourceExternalDebtId || null,
      friendId,
      externalContactId,
      externalContactName,
      externalContactDescription,
      direction,
      totalCents,
      paidCents,
      model,
      monthlyCents: model === 'fixed_amount' ? monthlyCents ?? 0 : computed.monthlyCents,
      months: runMonths,
      startDate,
      paymentDay: day,
      description: description.trim(),
    })
    setBusy(false)
    if (failure) setError(`Ratenplan konnte nicht erstellt werden: ${failure}`)
  }

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <form className="modal-card installment-create-modal" onSubmit={submit}>
      <div className="modal-heading"><div><div className="eyebrow">{recipientType === 'friend' ? 'GEMEINSAMER ZAHLUNGSPLAN' : 'PRIVATER ZAHLUNGSPLAN'}</div><h2>Ratenplan erstellen</h2><p>{recipientType === 'friend' ? 'Der andere Beteiligte muss den Plan bestätigen.' : 'Nur für dich sichtbar; kein Konto oder Einladung nötig.'}</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
      <div className="receipt-recipient-tabs"><button type="button" className={recipientType === 'friend' ? 'selected' : ''} onClick={() => { setRecipientType('friend'); setSourceDebtId(''); setSourceExternalDebtId('') }}>DebtTracker-Freund</button><button type="button" className={recipientType === 'external' ? 'selected' : ''} onClick={() => { setRecipientType('external'); setSourceDebtId(''); setSourceExternalDebtId('') }}>Externe Person / Organisation</button></div>
      {recipientType === 'friend' && eligibleDebts.length > 0 && <label className="form-label">Bestehende Schuld (optional)<select className="friend-select" value={sourceDebtId} onChange={(event) => selectSource(event.target.value)}><option value="">Neue Schuld erstellen</option>{eligibleDebts.map((debt) => <option key={debt.id} value={debt.id}>{debt.description || 'Schuld'} · {formatCents(cents(debt.amount))}</option>)}</select><small>Eine bestehende Schuld bleibt dieselbe Schuld und wird nicht doppelt gezählt.</small></label>}
      {recipientType === 'friend' ? <label className="form-label">Person<select className="friend-select" value={friendId} onChange={(event) => setFriendId(event.target.value)} disabled={Boolean(sourceDebt)} required><option value="">Person auswählen</option>{friends.map((friend) => <option key={friend.id} value={friend.id}>{friend.name}</option>)}</select></label>
        : <>{externalDebts.length > 0 && <label className="form-label">Bestehende private Schuld (optional)<select className="friend-select" value={sourceExternalDebtId} onChange={(event) => selectExternalSource(event.target.value)}><option value="">Neue Schuld erstellen</option>{externalDebts.map((debt) => <option key={debt.id} value={debt.id}>{externalContacts.find((contact) => contact.id === debt.contact_id)?.name ?? 'Externe Person'} · {debt.description || 'Schuld'} · {formatCents(cents(debt.amount) - cents(debt.paid_amount))} offen</option>)}</select><small>Die bestehende Schuld bleibt erhalten und wird nicht doppelt gezählt.</small></label>}<label className="form-label">Gespeicherter Kontakt<select className="friend-select" value={externalContactId || 'new'} disabled={Boolean(sourceExternalDebt)} onChange={(event) => { const id = event.target.value; setExternalContactId(id === 'new' ? '' : id); const contact = externalContacts.find((entry) => entry.id === id); setExternalContactName(contact?.name ?? ''); setExternalContactDescription(contact?.description ?? '') }}><option value="new">Neue externe Person oder Organisation</option>{externalContacts.map((contact) => <option key={contact.id} value={contact.id}>{contact.name}</option>)}</select></label>{!externalContactId && <div className="plan-form-grid"><label className="form-label">Name<input maxLength={120} value={externalContactName} onChange={(event) => setExternalContactName(event.target.value)} placeholder="z. B. Mama, Steueramt" required /></label><label className="form-label">Beschreibung (optional)<input maxLength={240} value={externalContactDescription} onChange={(event) => setExternalContactDescription(event.target.value)} placeholder="Notiz" /></label></div>}</>}
      {recipientType === 'friend' && !sourceDebt && <div className="direction-toggle"><button type="button" className={direction === 'owed' ? 'selected' : ''} onClick={() => setDirection('owed')}><ArrowDownLeft size={15} /> Mir wird geschuldet</button><button type="button" className={direction === 'owe' ? 'selected' : ''} onClick={() => setDirection('owe')}><ArrowUpRight size={15} /> Ich schulde</button></div>}
      {recipientType === 'external' && <div className="direction-toggle"><button type="button" disabled={Boolean(sourceExternalDebt)} className={direction === 'owed' ? 'selected' : ''} onClick={() => setDirection('owed')}><ArrowDownLeft size={15} /> Mir wird geschuldet</button><button type="button" disabled={Boolean(sourceExternalDebt)} className={direction === 'owe' ? 'selected' : ''} onClick={() => setDirection('owe')}><ArrowUpRight size={15} /> Ich schulde</button></div>}
      <div className="plan-form-grid"><label className="form-label">Gesamtschuld (CHF)<input inputMode="decimal" value={total} onChange={(event) => setTotal(event.target.value)} disabled={Boolean(sourceDebt || sourceExternalDebt)} placeholder="0.00" required /></label><label className="form-label">Bereits bezahlt (CHF)<input inputMode="decimal" value={paid} onChange={(event) => setPaid(event.target.value)} disabled={Boolean(sourceDebt || sourceExternalDebt)} placeholder="0.00" required /></label></div>
      <fieldset className="plan-model-select"><legend>Zahlungsmodell</legend><label><input type="radio" name="model" checked={model === 'fixed_amount'} onChange={() => setModel('fixed_amount')} /> Feste Monatsrate <small>Enddatum automatisch berechnen</small></label><label><input type="radio" name="model" checked={model === 'fixed_term'} onChange={() => setModel('fixed_term')} /> Feste Laufzeit <small>Rate automatisch berechnen</small></label></fieldset>
      <div className="plan-form-grid">{model === 'fixed_amount' ? <label className="form-label">Monatliche Rate (CHF)<input inputMode="decimal" value={monthly} onChange={(event) => setMonthly(event.target.value)} placeholder="500.00" required={remainingCents > 0} /></label> : <label className="form-label">Laufzeit (Monate)<input type="number" min="1" max="1200" value={months} onChange={(event) => setMonths(event.target.value)} required={remainingCents > 0} /></label>}<label className="form-label">Zahlungstag<input type="number" min="1" max="31" value={paymentDay} onChange={(event) => setPaymentDay(event.target.value)} required /></label></div>
      <div className="plan-form-grid"><label className="form-label">Startdatum<input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} required /></label><label className="form-label">Beschreibung<input maxLength={240} value={description} onChange={(event) => setDescription(event.target.value)} disabled={Boolean(sourceExternalDebt)} placeholder="z. B. Mietkaution" /></label></div>
      <div className="plan-preview">{remainingCents > 0 ? <><span>Monatsrate <strong>{formatCents(computed.monthlyCents)}</strong></span><span>Voraussichtlicher Abschluss <strong>{displayDate(computed.installments.at(-1)?.dueOn)}</strong></span><span>Verbleibende Raten <strong>{computed.installments.length}</strong></span></> : <span>Die Restschuld muss grösser als null sein.</span>}</div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-foot"><button type="button" className="button button-secondary" onClick={onClose}>Abbrechen</button><button className="button button-primary" disabled={busy || (recipientType === 'friend' && friends.length === 0) || (recipientType === 'external' && !externalContactId && !externalContactName.trim())}>{busy ? 'Wird erstellt …' : 'Ratenplan anlegen'}</button></div>
    </form>
  </div>
}

function planLabel(status: Plan['status']): string {
  return ({ pending: 'Ausstehend', active: 'Aktiv', paused: 'Pausiert', completed: 'Abgeschlossen', rejected: 'Abgelehnt' })[status]
}

function changeLabel(request: ChangeRequest): string {
  if (request.change_type === 'terms') return request.requested_monthly_amount
    ? `Neue Rate ${formatCents(cents(request.requested_monthly_amount))}`
    : `Neue Laufzeit ${request.requested_duration_months} Monate`
  return ({ pause: 'Pause', resume: 'Fortsetzen', finish: 'Plan beenden' })[request.change_type]
}
