import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Camera, Check, ChevronDown, CircleHelp,
  CalendarDays, Download, FileImage, FileText, HandCoins, Home, LogOut, Moon, MoreHorizontal, Plus, Search, Settings,
  ShieldCheck, Sun, Users, Wallet, X,
} from 'lucide-react'
import { createWorker } from 'tesseract.js'
import { supabase } from './lib/supabase'
import type { Debt, ExternalContact, Payment, PrivateExternalDebt } from './lib/types'
import {
  analyzeReceipt, analyzeReceiptWords, calculateSelectedShareAmounts, calculateShareCents, parseShareBasisPoints,
  type ReceiptItem, type ReceiptOCRWord,
} from './lib/receipt'
import {
  createAuthRedirectUrl, createInvitationToken, formatInvitationError, hashInvitationToken, isInvitationToken,
  pendingInvitationStorageKey, resolvePublicAppOrigin,
} from './lib/invitations'
import { centsToDecimal, parseCents } from './lib/installments'
import InstallmentsPage from './components/InstallmentsPage'

type Page = 'Übersicht' | 'Schulden' | 'Ratenzahlungen' | 'Freunde' | 'Belege' | 'Einstellungen'
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }
type FriendInvitationSummary = {
  id: string
  invitee_email: string | null
  status: string
  expires_at: string
  created_at: string
  declined_at: string | null
}
type FriendInvitationPreview = {
  inviter_name: string
  status: 'pending' | 'expired' | 'accepted' | 'declined' | 'revoked' | 'already_friends' | 'self_invite'
  expires_at: string
}
type ReceiptSaveRequest = {
  recipientType: 'friend' | 'external'
  friendId: string
  externalContactId: string
  externalContactName: string
  externalContactDescription: string
  direction: 'owe' | 'owed'
  globalShareBasisPoints: number
  merchantName: string
  purchasedOn: string
  totalCents: number | null
  extractedText: string
  file: File
  items: ReceiptItem[]
}
const navigation: { name: Page; icon: typeof Home }[] = [
  { name: 'Übersicht', icon: Home },
  { name: 'Schulden', icon: ArrowLeftRight },
  { name: 'Ratenzahlungen', icon: CalendarDays },
  { name: 'Freunde', icon: Users },
  { name: 'Belege', icon: FileText },
  { name: 'Einstellungen', icon: Settings },
]

const money = (amount: number) => new Intl.NumberFormat('de-CH', {
  style: 'currency', currency: 'CHF', maximumFractionDigits: 2,
}).format(amount)

function formatSignedCents(value: number): string {
  return `${value < 0 ? '-' : ''}${centsToDecimal(Math.abs(value))}`
}

function parseSignedCents(value: string): number | null {
  const clean = value.trim()
  const negative = clean.startsWith('-')
  const cents = parseCents(negative ? clean.slice(1) : clean)
  return cents === null ? null : negative ? -cents : cents
}

function App() {
  const [page, setPage] = useState<Page>('Übersicht')
  const [currentDate] = useState(() => new Date())
  const [dark, setDark] = useState(() => localStorage.getItem('debttracker-theme-v2') !== 'light')
  const [user, setUser] = useState<{ id: string; email?: string } | null>(null)
  const [debts, setDebts] = useState<Debt[]>([])
  const [privateExternalDebts, setPrivateExternalDebts] = useState<PrivateExternalDebt[]>([])
  const [externalContacts, setExternalContacts] = useState<ExternalContact[]>([])
  const [loading, setLoading] = useState(Boolean(supabase))
  const [authError, setAuthError] = useState('')
  const [authMessage, setAuthMessage] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [signUp, setSignUp] = useState(false)
  const [forgotPassword, setForgotPassword] = useState(false)
  const [passwordRecovery, setPasswordRecovery] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingDebt, setEditingDebt] = useState<Debt | null>(null)
  const [notice, setNotice] = useState('')
  const [friendIds, setFriendIds] = useState<string[]>([])
  const [friendNames, setFriendNames] = useState<Record<string, string>>({})
  const [friendAliases, setFriendAliases] = useState<Record<string, string>>({})
  const [profileName, setProfileName] = useState('')
  const [invitations, setInvitations] = useState<FriendInvitationSummary[]>([])
  const [createdInviteLink, setCreatedInviteLink] = useState('')
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(() => {
    const queryToken = new URLSearchParams(window.location.search).get('invite')
    if (isInvitationToken(queryToken)) return queryToken
    try {
      const storedToken = window.localStorage.getItem(pendingInvitationStorageKey)
      return isInvitationToken(storedToken) ? storedToken : null
    } catch {
      return null
    }
  })
  const [incomingInvitation, setIncomingInvitation] = useState<FriendInvitationPreview | null>(null)
  const [incomingInvitationLoading, setIncomingInvitationLoading] = useState(false)
  const [incomingInvitationError, setIncomingInvitationError] = useState('')
  const [invitationActionBusy, setInvitationActionBusy] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<InstallPrompt | null>(null)
  const [scanRequest, setScanRequest] = useState(0)

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    localStorage.setItem('debttracker-theme-v2', dark ? 'dark' : 'light')
  }, [dark])

  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as InstallPrompt)
    }
    window.addEventListener('beforeinstallprompt', handleInstallPrompt)
    return () => window.removeEventListener('beforeinstallprompt', handleInstallPrompt)
  }, [])

  useEffect(() => {
    const url = new URL(window.location.href)
    const queryToken = url.searchParams.get('invite')
    let storedToken: string | null = null
    try {
      storedToken = window.localStorage.getItem(pendingInvitationStorageKey)
    } catch {
      if (queryToken) setAuthMessage('Die Einladung bleibt in dieser Seite gespeichert, bis du dich angemeldet hast.')
    }

    const token = queryToken ?? storedToken
    if (!token) return
    if (!isInvitationToken(token)) {
      setIncomingInvitationError('Der Einladungslink ist ungültig.')
      return
    }
    if (queryToken) {
      try {
        window.localStorage.setItem(pendingInvitationStorageKey, token)
        url.searchParams.delete('invite')
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
      } catch {
        setAuthMessage('Die Einladung bleibt in dieser Seite gespeichert, bis du dich angemeldet hast.')
      }
    }
  }, [pendingInviteToken])

  useEffect(() => {
    if (!supabase) return
    let active = true
    supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return
      if (error) setAuthError(error.message)
      setUser(data.session?.user ? { id: data.session.user.id, email: data.session.user.email } : null)
      setLoading(false)
    })
    const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true)
      if (event === 'SIGNED_OUT') {
        setPasswordRecovery(false)
        setIncomingInvitation(null)
      }
      setUser(session?.user ? { id: session.user.id, email: session.user.email } : null)
      if (!session?.user) {
        setDebts([])
        setPrivateExternalDebts([])
        setExternalContacts([])
        setFriendIds([])
        setFriendNames({})
        setFriendAliases({})
        setProfileName('')
        setInvitations([])
      }
    })
    return () => { active = false; listener.subscription.unsubscribe() }
  }, [])

  useEffect(() => {
    if (!supabase || !user) return
    const client = supabase
    let active = true
    const refreshDebts = async () => {
      const { data, error } = await client.from('debts').select('*').order('created_at', { ascending: false })
      if (!active) return
      if (error) setNotice(`Schulden konnten nicht geladen werden: ${error.message}`)
      else setDebts((data ?? []) as Debt[])
    }
    void refreshDebts()
    const channel = client.channel(`debts-${user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'debts' }, () => { void refreshDebts() })
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR' && active) setNotice('Live-Synchronisierung der Schulden ist fehlgeschlagen.')
      })
    return () => { active = false; void client.removeChannel(channel) }
  }, [user])

  useEffect(() => {
    if (!supabase || !user) return
    const client = supabase
    let active = true
    const loadExternal = async () => {
      const [debtsResult, contactsResult] = await Promise.all([
        client.from('private_external_debts').select('*').order('created_at', { ascending: false }),
        client.from('external_contacts').select('*').order('name'),
      ])
      if (!active) return
      if (debtsResult.error) setNotice(`Private externe Schulden konnten nicht geladen werden: ${debtsResult.error.message}`)
      else setPrivateExternalDebts((debtsResult.data ?? []) as PrivateExternalDebt[])
      if (contactsResult.error) setNotice(`Externe Kontakte konnten nicht geladen werden: ${contactsResult.error.message}`)
      else setExternalContacts((contactsResult.data ?? []) as ExternalContact[])
    }
    void loadExternal()
    const channel = client.channel(`private-external-debts-${user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_external_debts', filter: `owner_id=eq.${user.id}` }, () => { void loadExternal() })
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR' && active) setNotice('Private externe Schulden konnten nicht live synchronisiert werden.')
      })
    return () => { active = false; void client.removeChannel(channel) }
  }, [user])

  useEffect(() => {
    if (!supabase || !user) return
    const client = supabase
    let active = true
    const loadFriends = async () => {
      const { data: links, error: linksError } = await client.from('friendships')
        .select('user_a,user_b').or(`user_a.eq.${user.id},user_b.eq.${user.id}`)
      if (!active) return
      if (linksError) { setNotice(`Freunde konnten nicht geladen werden: ${linksError.message}`); return }
      const ids = (links ?? []).map((link) => link.user_a === user.id ? link.user_b : link.user_a)
      setFriendIds(ids)
      if (ids.length) {
        const [profilesResult, aliasesResult] = await Promise.all([
          client.from('profiles').select('id,display_name').in('id', ids),
          client.from('friend_aliases').select('friend_id,display_name').eq('owner_id', user.id).in('friend_id', ids),
        ])
        if (!active) return
        if (profilesResult.error) setNotice(`Profile konnten nicht geladen werden: ${profilesResult.error.message}`)
        else setFriendNames((current) => ({ ...current, ...Object.fromEntries((profilesResult.data ?? []).map((profile) => [profile.id, profile.display_name])) }))
        if (aliasesResult.error) {
          setFriendAliases({})
          setNotice(`Eigene Freundesnamen konnten nicht geladen werden: ${aliasesResult.error.message}`)
        }
        else setFriendAliases(Object.fromEntries((aliasesResult.data ?? []).map((alias) => [alias.friend_id, alias.display_name])))
      } else {
        setFriendAliases({})
      }
      const { data: invites, error: invitesError } = await client.from('friend_invitations')
        .select('id,invitee_email,status,expires_at,created_at,declined_at').eq('inviter_id', user.id).order('created_at', { ascending: false })
      if (!active) return
      if (invitesError) setNotice(`Einladungen konnten nicht geladen werden: ${formatInvitationError(invitesError)}`)
      else setInvitations(invites ?? [])
    }
    void loadFriends()
    const channel = client.channel(`friends-${user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'friendships', filter: `user_a=eq.${user.id}` }, () => { void loadFriends() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'friendships', filter: `user_b=eq.${user.id}` }, () => { void loadFriends() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'friend_invitations', filter: `inviter_id=eq.${user.id}` }, () => { void loadFriends() })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'friend_aliases', filter: `owner_id=eq.${user.id}` }, () => { void loadFriends() })
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR' && active) setNotice('Freundesliste konnte nicht live synchronisiert werden.')
      })
    return () => { active = false; void client.removeChannel(channel) }
  }, [user])

  useEffect(() => {
    if (!supabase || !user) return
    let active = true
    supabase.from('profiles').select('display_name').eq('id', user.id).single().then(({ data, error }) => {
      if (!active) return
      if (error) setNotice(`Profil konnte nicht geladen werden: ${error.message}`)
      else setProfileName(data.display_name)
    })
    return () => { active = false }
  }, [user])

  useEffect(() => {
    if (!supabase || !user || !pendingInviteToken) {
      return
    }
    const client = supabase
    let active = true
    setIncomingInvitation(null)
    setIncomingInvitationError('')
    setIncomingInvitationLoading(true)
    const preview = async () => {
      try {
        const tokenHash = await hashInvitationToken(pendingInviteToken)
        const { data, error } = await client.rpc('preview_friend_invitation', { p_token_hash: tokenHash })
        if (!active) return
        if (error) {
          setIncomingInvitationError(formatInvitationError(error))
          return
        }
        if (!data) {
          setIncomingInvitationError('Der Einladungslink ist ungültig oder gehört zu keiner aktiven Einladung.')
          return
        }
        setIncomingInvitation(data as FriendInvitationPreview)
      } catch (reason) {
        if (active)         setIncomingInvitationError(formatInvitationError({ message: reason instanceof Error ? reason.message : String(reason) }))
      } finally {
        if (active) setIncomingInvitationLoading(false)
      }
    }
    void preview()
    return () => { active = false }
  }, [user, pendingInviteToken])

  const totals = useMemo(() => {
    const result = debts.reduce((summary, debt) => {
      if (debt.status !== 'confirmed') return summary
      const remaining = Math.max(0, Number(debt.amount) - Number(debt.paid_amount ?? 0))
      if (debt.creditor_id === user?.id) summary.owed += remaining
      else summary.owe += remaining
      return summary
    }, { owed: 0, owe: 0 })
    privateExternalDebts.filter((debt) => debt.status === 'open').forEach((debt) => {
      const remaining = Math.max(0, Number(debt.amount) - Number(debt.paid_amount))
      if (debt.direction === 'owed') result.owed += remaining
      else result.owe += remaining
    })
    return result
  }, [debts, privateExternalDebts, user])
  const displayFriendNames = useMemo(() => ({
    ...friendNames,
    ...Object.fromEntries(Object.entries(friendAliases).map(([id, alias]) => [id, alias || friendNames[id] || 'DebtTracker-Nutzer'])),
  }), [friendAliases, friendNames])
  const personNames = useMemo(() => ({
    ...displayFriendNames,
    ...Object.fromEntries(externalContacts.map((contact) => [`external:${contact.id}`, contact.name])),
  }), [displayFriendNames, externalContacts])
  const personTotals = useMemo(() => {
    const balances = new Map<string, { owed: number; owe: number }>()
    debts.filter((debt) => debt.status === 'confirmed').forEach((debt) => {
      const personId = debt.debtor_id === user?.id ? debt.creditor_id : debt.debtor_id
      const balance = balances.get(personId) ?? { owed: 0, owe: 0 }
      const remaining = Math.max(0, Number(debt.amount) - Number(debt.paid_amount ?? 0))
      if (debt.creditor_id === user?.id) balance.owed += remaining
      else balance.owe += remaining
      balances.set(personId, balance)
    })
    privateExternalDebts.filter((debt) => debt.status === 'open').forEach((debt) => {
      const personId = `external:${debt.contact_id}`
      const balance = balances.get(personId) ?? { owed: 0, owe: 0 }
      const remaining = Math.max(0, Number(debt.amount) - Number(debt.paid_amount))
      if (debt.direction === 'owed') balance.owed += remaining
      else balance.owe += remaining
      balances.set(personId, balance)
    })
    return Array.from(balances.entries())
  }, [debts, privateExternalDebts, user])

  const handleAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!supabase) return
    setAuthError('')
    setAuthMessage('')
    setAuthBusy(true)
    const values = new FormData(event.currentTarget)
    const email = String(values.get('email') ?? '')
    const invitationFromUrl = new URLSearchParams(window.location.search).get('invite')
    const invitationToken = pendingInviteToken ?? (isInvitationToken(invitationFromUrl) ? invitationFromUrl : null)
    try {
      if (passwordRecovery) {
        const password = String(values.get('password') ?? '')
        const confirmation = String(values.get('confirmPassword') ?? '')
        if (password !== confirmation) {
          setAuthError('Die Passwörter stimmen nicht überein.')
          return
        }
        const { error } = await supabase.auth.updateUser({ password })
        if (error) setAuthError(error.message)
        else {
          setPasswordRecovery(false)
          setAuthMessage('Dein Passwort wurde geändert.')
        }
        return
      }

      const emailRedirectTo = createAuthRedirectUrl(window.location.origin, invitationToken)
      if (forgotPassword) {
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: emailRedirectTo })
        if (error) setAuthError(error.message)
        else setAuthMessage('Falls ein Konto zu dieser Adresse besteht, erhältst du einen Link zum Zurücksetzen des Passworts.')
        return
      }

      const password = String(values.get('password') ?? '')
      const result = signUp
        ? await supabase.auth.signUp({ email, password, options: { emailRedirectTo } })
        : await supabase.auth.signInWithPassword({ email, password })
      if (result.error) setAuthError(result.error.message)
      else if (signUp && !result.data.session) setAuthMessage('Bitte bestätige deine E-Mail-Adresse über den Link in deinem Posteingang. Danach kehrst du zu DebtTracker zurück.')
    } catch (reason) {
      setAuthError(reason instanceof Error ? reason.message : 'Authentifizierung fehlgeschlagen.')
    } finally {
      setAuthBusy(false)
    }
  }

  const saveReceiptDebts = async (request: ReceiptSaveRequest): Promise<string | null> => {
    if (!supabase || !user) return 'Bitte melde dich erneut an.'
    const client = supabase
    const selected = request.items.filter((item) => item.selected)
    if (!request.file || !selected.length || selected.some((item) =>
      !Number.isSafeInteger(item.amountCents) || item.amountCents === null
      || !item.description.trim() || !Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0
    )) return 'Wähle mindestens ein Produkt mit gültigem Betrag, Namen und Menge.'
    if (request.recipientType === 'friend' && !friendIds.includes(request.friendId)) return 'Wähle einen verknüpften DebtTracker-Freund.'
    if (request.recipientType === 'external' && !request.externalContactId && !request.externalContactName.trim()) return 'Gib den Namen der externen Person oder Organisation ein.'
    const shareAmounts = calculateSelectedShareAmounts(request.items, request.globalShareBasisPoints)
    const withShares = request.items.map((item, index) => {
      const basisPoints = item.shareBasisPoints ?? request.globalShareBasisPoints
      return {
        ...item,
        shareBasisPoints: item.selected ? basisPoints : null,
        shareAmountCents: shareAmounts[index],
      }
    })
    const debtCents = withShares.filter((item) => item.selected).reduce((sum, item) => sum + (item.shareAmountCents ?? 0), 0)
    if (!Number.isSafeInteger(debtCents) || debtCents <= 0) return 'Der ausgewählte Anteil muss grösser als CHF 0.00 sein.'
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(request.file.type) || request.file.size > 10 * 1024 * 1024) {
      return 'Bitte wähle ein JPEG-, PNG- oder WebP-Bild unter 10 MB.'
    }

    const storagePath = `${user.id}/${crypto.randomUUID()}-${request.file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const { error: uploadError } = await client.storage.from('receipts').upload(storagePath, request.file, {
      contentType: request.file.type,
      upsert: false,
    })
    if (uploadError) return `Beleg konnte nicht sicher gespeichert werden: ${uploadError.message}`
    const { data: receipt, error: receiptError } = await client.from('receipts').insert({
      owner_id: user.id,
      storage_path: storagePath,
      extracted_text: request.extractedText,
      merchant_name: request.merchantName.trim().slice(0, 120),
      purchased_on: request.purchasedOn || null,
      total_amount: request.totalCents === null ? null : centsToDecimal(request.totalCents),
    }).select('id').single()
    if (receiptError) {
      const { error: cleanupError } = await client.storage.from('receipts').remove([storagePath])
      return `Beleg konnte nicht gespeichert werden: ${receiptError.message}${cleanupError ? ` (Datei-Bereinigung fehlgeschlagen: ${cleanupError.message})` : ''}`
    }

    const itemPayload = withShares.map((item, index) => ({
      description: item.description.trim(),
      kind: item.kind,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      amountCents: item.amountCents,
      selected: item.selected,
      shareBasisPoints: item.shareBasisPoints,
      shareAmountCents: item.shareAmountCents,
      position: index,
    }))
    const description = [request.merchantName.trim(), selected.map((item) => item.description.trim()).join(', ')]
      .filter(Boolean).join(' · ').slice(0, 240)
    const occurredOn = request.purchasedOn || new Date().toISOString().slice(0, 10)
    const result = request.recipientType === 'friend'
      ? await client.rpc('create_shared_receipt_debt', {
        p_receipt_id: receipt.id,
        p_other_user_id: request.friendId,
        p_direction: request.direction,
        p_description: description,
        p_occurred_on: occurredOn,
        p_items: itemPayload,
      })
      : await client.rpc('create_private_receipt_debt', {
        p_receipt_id: receipt.id,
        p_contact_id: request.externalContactId || null,
        p_contact_name: request.externalContactName.trim() || null,
        p_contact_description: request.externalContactDescription.trim(),
        p_direction: request.direction,
        p_description: description,
        p_occurred_on: occurredOn,
        p_items: itemPayload,
      })

    if (result.error) {
      const cleanupProblems: string[] = []
      const { error: metadataError } = await client.from('receipts').delete().eq('id', receipt.id)
      if (metadataError) cleanupProblems.push(metadataError.message)
      const { error: fileError } = await client.storage.from('receipts').remove([storagePath])
      if (fileError) cleanupProblems.push(fileError.message)
      return `Schuld konnte nicht gespeichert werden: ${result.error.message}${cleanupProblems.length ? ` (Bereinigung fehlgeschlagen: ${cleanupProblems.join('; ')})` : ''}`
    }

    if (request.recipientType === 'friend') {
      setDebts((current) => [result.data as Debt, ...current])
      setNotice('Schuld erstellt. Sie wartet auf die Bestätigung der anderen Person.')
    } else {
      const savedDebt = result.data as PrivateExternalDebt
      setPrivateExternalDebts((current) => [savedDebt, ...current])
      if (!externalContacts.some((contact) => contact.id === savedDebt.contact_id)) {
        setExternalContacts((current) => [...current, {
          id: savedDebt.contact_id,
          owner_id: user.id,
          name: request.externalContactName.trim(),
          description: request.externalContactDescription.trim(),
          created_at: new Date().toISOString(),
        }])
      }
      setNotice('Private Schuld gespeichert.')
    }
    return null
  }

  const createDebt = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!supabase || !user) return
    const form = new FormData(event.currentTarget)
    const amount = Number(form.get('amount'))
    if (editingDebt) {
      if (!Number.isFinite(amount) || amount <= 0) { setNotice('Bitte gib einen gültigen Betrag ein.'); return }
      const { data, error } = await supabase.rpc('update_pending_debt', {
        p_debt_id: editingDebt.id,
        p_amount: amount,
        p_description: String(form.get('description') ?? '').trim(),
        p_occurred_on: String(form.get('date') ?? ''),
      })
      if (error) setNotice(`Schuld konnte nicht bearbeitet werden: ${error.message}`)
      else {
        setDebts((current) => current.map((item) => item.id === editingDebt.id ? data as Debt : item))
        setModalOpen(false)
        setEditingDebt(null)
        setNotice('Die ausstehende Schuld wurde aktualisiert.')
      }
      return
    }
    const otherUserId = String(form.get('person') ?? '').trim()
    const direction = String(form.get('direction'))
    if (!Number.isFinite(amount) || amount <= 0 || !otherUserId || otherUserId === user.id) {
      setNotice('Bitte gib einen gültigen Betrag und die Benutzer-ID einer anderen Person ein.')
      return
    }
    const { data, error } = await supabase.from('debts').insert({
      creditor_id: direction === 'owed' ? user.id : otherUserId,
      debtor_id: direction === 'owed' ? otherUserId : user.id,
      created_by: user.id,
      amount,
      paid_amount: 0,
      currency: 'CHF',
      description: String(form.get('description') ?? '').trim(),
      status: 'pending',
      occurred_on: String(form.get('date') ?? new Date().toISOString().slice(0, 10)),
    }).select().single()
    if (error) setNotice(`Schuld konnte nicht gespeichert werden: ${error.message}`)
    else {
      setDebts((current) => [data as Debt, ...current])
      setModalOpen(false)
      setNotice('Die Schuld wurde erstellt und wartet auf Bestätigung.')
    }
  }

  const updateDebtStatus = async (debt: Debt, status: 'confirmed' | 'rejected') => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('respond_to_debt', { p_debt_id: debt.id, p_accept: status === 'confirmed' })
    if (error) setNotice(`Status konnte nicht geändert werden: ${error.message}`)
    else setDebts((current) => current.map((item) => item.id === debt.id ? data as Debt : item))
  }

  const deleteDebt = async (debt: Debt) => {
    if (!supabase || !window.confirm('Möchtest du diese ausstehende Schuld wirklich löschen?')) return
    const { error } = await supabase.rpc('delete_pending_debt', { p_debt_id: debt.id })
    if (error) setNotice(`Schuld konnte nicht gelöscht werden: ${error.message}`)
    else { setDebts((current) => current.filter((item) => item.id !== debt.id)); setNotice('Die ausstehende Schuld wurde gelöscht.') }
  }

  const recordPayment = async (debtId: string, amount: number, note: string) => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    const { error } = await supabase.rpc('record_payment', { p_debt_id: debtId, p_amount: amount, p_note: note })
    if (error) return error.message
    const { data, error: loadError } = await supabase.from('debts').select('*').eq('id', debtId).single()
    if (loadError) return `Zahlung wurde gespeichert, aber der aktuelle Stand konnte nicht geladen werden: ${loadError.message}`
    setDebts((current) => current.map((item) => item.id === debtId ? data as Debt : item))
    return null
  }

  const saveProfileName = async (name: string) => {
    if (!supabase || !user) return 'Bitte melde dich erneut an.'
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 80) return 'Der Name muss zwischen 1 und 80 Zeichen lang sein.'
    const { error } = await supabase.from('profiles').update({ display_name: cleanName }).eq('id', user.id)
    if (error) return error.message
    setProfileName(cleanName)
    return null
  }

  const saveFriendAlias = async (friendId: string, value: string): Promise<string | null> => {
    if (!supabase || !user) return 'Bitte melde dich erneut an.'
    if (!friendIds.includes(friendId)) return 'Dieser Nutzer ist nicht mehr mit dir verknüpft.'
    const alias = value.trim()
    if (alias.length > 80) return 'Der eigene Name darf höchstens 80 Zeichen lang sein.'
    try {
      const result = alias
        ? await supabase.from('friend_aliases').upsert({
          owner_id: user.id,
          friend_id: friendId,
          display_name: alias,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'owner_id,friend_id' })
        : await supabase.from('friend_aliases').delete().eq('owner_id', user.id).eq('friend_id', friendId)
      if (result.error) {
        const message = result.error.code === '42P01' || result.error.code === 'PGRST205'
          ? 'Die Freundesnamen-Datenbank ist noch nicht eingerichtet. Führe die Migration 20261213000000_friend_aliases_and_removal.sql aus.'
          : `Eigener Name konnte nicht gespeichert werden: ${result.error.message}`
        return message
      }
      setFriendAliases((current) => {
        const next = { ...current }
        if (alias) next[friendId] = alias
        else delete next[friendId]
        return next
      })
      setNotice(alias ? 'Eigener Freundesname gespeichert.' : 'Eigener Name zurückgesetzt.')
      return null
    } catch (reason) {
      return `Eigener Name konnte nicht gespeichert werden: ${reason instanceof Error ? reason.message : String(reason)}`
    }
  }

  const removeFriend = async (friendId: string): Promise<string | null> => {
    if (!supabase || !user) return 'Bitte melde dich erneut an.'
    try {
      const { error } = await supabase.rpc('remove_friend', { p_friend_id: friendId })
      if (error) {
        const message = error.code === 'PGRST202' || error.code === '42883'
          ? 'Die Freundesverwaltung ist noch nicht eingerichtet. Führe die Migration 20261213000000_friend_aliases_and_removal.sql aus.'
          : `Freund konnte nicht entfernt werden: ${error.message}`
        return message
      }
      setFriendIds((current) => current.filter((id) => id !== friendId))
      setFriendAliases((current) => {
        const next = { ...current }
        delete next[friendId]
        return next
      })
      setNotice('Freund entfernt. Vorhandene Schulden und Zahlungen bleiben erhalten.')
      return null
    } catch (reason) {
      return `Freund konnte nicht entfernt werden: ${reason instanceof Error ? reason.message : String(reason)}`
    }
  }

  const sendFriendInvite = async (): Promise<string | null> => {
    if (!supabase) return 'Supabase ist nicht konfiguriert.'
    if (!user) return 'Bitte melde dich an, bevor du eine Einladung erstellst.'
    const publicOrigin = resolvePublicAppOrigin(window.location.origin, import.meta.env.VITE_PUBLIC_APP_URL)
    if (!publicOrigin) {
      const message = 'Einladungslinks benötigen die öffentliche Website-URL. Setze VITE_PUBLIC_APP_URL auf die Live-URL deiner App.'
      setNotice(message)
      return message
    }
    const client = supabase
    try {
      const token = createInvitationToken()
      const tokenHash = await hashInvitationToken(token)
      const { error } = await client.rpc('create_friend_invitation', { p_token_hash: tokenHash })
      if (error) {
        const message = formatInvitationError(error)
        setNotice(`Einladung konnte nicht erstellt werden: ${message}`)
        return message
      }
      const url = new URL('/', publicOrigin)
      url.searchParams.set('invite', token)
      setCreatedInviteLink(url.toString())
      setNotice('Einladungslink erstellt. Er ist 7 Tage gültig.')
      const refreshed = await client.from('friend_invitations')
        .select('id,invitee_email,status,expires_at,created_at,declined_at')
        .eq('inviter_id', user.id).order('created_at', { ascending: false })
      if (refreshed.error) setNotice(`Einladungslink erstellt, aber die Liste konnte nicht aktualisiert werden: ${formatInvitationError(refreshed.error)}`)
      else setInvitations(refreshed.data ?? [])
      return null
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Einladung konnte nicht erstellt werden.'
      setNotice(message)
      return message
    }
  }

  const clearPendingInvitation = () => {
    try {
      window.localStorage.removeItem(pendingInvitationStorageKey)
    } catch {
      setNotice('Die Einladung wurde bearbeitet, aber der Browser konnte den gespeicherten Link nicht entfernen.')
    }
    const url = new URL(window.location.href)
    url.searchParams.delete('invite')
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
    setPendingInviteToken(null)
    setIncomingInvitation(null)
    setIncomingInvitationError('')
  }

  const respondToFriendInvitation = async (accept: boolean) => {
    if (!user) {
      setIncomingInvitationError('Bitte melde dich an, um diese Einladung anzunehmen oder abzulehnen.')
      return
    }
    if (!supabase) {
      setIncomingInvitationError('Supabase ist nicht konfiguriert. Die Einladung konnte nicht verarbeitet werden.')
      return
    }
    if (!pendingInviteToken) {
      setIncomingInvitationError('Der Einladungslink ist ungültig oder nicht mehr verfügbar.')
      return
    }
    setInvitationActionBusy(true)
    setIncomingInvitationError('')
    try {
      const tokenHash = await hashInvitationToken(pendingInviteToken)
      const client = supabase
      const { error } = accept
        ? await client.rpc('accept_friend_invitation', { p_token_hash: tokenHash })
        : await client.rpc('decline_friend_invitation', { p_token_hash: tokenHash })
      if (error) {
        const message = formatInvitationError(error)
        setIncomingInvitationError(message)
        if (message.includes('abgelaufen')) {
          setIncomingInvitation((current) => current ? { ...current, status: 'expired' } : current)
        }
        return
      }

      clearPendingInvitation()
      if (!accept) {
        setNotice('Einladung abgelehnt.')
        return
      }

      setPage('Freunde')
      setNotice('Freundschaft bestätigt. Ihr könnt jetzt gemeinsame Schulden erfassen.')
      const { data: links, error: linksError } = await client.from('friendships')
        .select('user_a,user_b').or(`user_a.eq.${user.id},user_b.eq.${user.id}`)
      if (linksError) {
        setNotice(`Freundschaft bestätigt, aber die Freundesliste konnte nicht aktualisiert werden: ${linksError.message}`)
        return
      }
      const ids = (links ?? []).map((link) => link.user_a === user.id ? link.user_b : link.user_a)
      setFriendIds(ids)
      if (ids.length) {
        const [profilesResult, aliasesResult] = await Promise.all([
          client.from('profiles').select('id,display_name').in('id', ids),
          client.from('friend_aliases').select('friend_id,display_name').eq('owner_id', user.id).in('friend_id', ids),
        ])
        if (profilesResult.error) setNotice(`Freundschaft bestätigt, aber Namen konnten nicht geladen werden: ${profilesResult.error.message}`)
        else setFriendNames((current) => ({ ...current, ...Object.fromEntries((profilesResult.data ?? []).map((profile) => [profile.id, profile.display_name])) }))
        if (aliasesResult.error) {
          setFriendAliases({})
          setNotice(`Eigene Freundesnamen konnten nicht geladen werden: ${aliasesResult.error.message}`)
        }
        else setFriendAliases(Object.fromEntries((aliasesResult.data ?? []).map((alias) => [alias.friend_id, alias.display_name])))
      } else setFriendAliases({})
    } catch (reason) {
      setIncomingInvitationError(`Einladung konnte nicht verarbeitet werden: ${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setInvitationActionBusy(false)
    }
  }

  const signOut = async () => {
    if (!supabase) return
    const { error } = await supabase.auth.signOut()
    if (error) setNotice(`Abmelden fehlgeschlagen: ${error.message}`)
  }

  const exportData = () => {
    const blob = new Blob([JSON.stringify(debts, null, 2)], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'debttracker-export.json'
    link.click()
    URL.revokeObjectURL(link.href)
  }

  const installApp = async () => {
    if (!installPrompt) return
    await installPrompt.prompt()
    await installPrompt.userChoice
    setInstallPrompt(null)
  }
  const openScanner = () => {
    setPage('Belege')
    setScanRequest((value) => value + 1)
  }

  if (!supabase) return <SetupScreen currentYear={currentDate.getFullYear()} />
  if (loading && !user) return <div className="loading-screen"><div className="brand-mark"><Wallet size={23} /></div><p>DebtTracker wird geladen …</p></div>
  if (!user || passwordRecovery) return (
    <div className="auth-page">
      <div className="auth-brand"><Brand /></div>
      <div className="auth-layout">
        <section className="auth-intro">
          <div className="eyebrow"><span className="live-dot" /> PRIVAT. ÜBERSICHTLICH. FAIR.</div>
          <h1>Geld unter<br />Freunden. <span>Geklärt.</span></h1>
          <p>Behalte den Überblick, ohne dass Geld zwischen euch steht. Einfach, transparent und nur für euch beide.</p>
          <div className="auth-points">
            <div><ShieldCheck size={18} /> Deine Daten bleiben privat</div>
            <div><HandCoins size={18} /> Gemeinsame Schulden, fair bestätigt</div>
            <div><FileImage size={18} /> Kassenbelege direkt erfassen</div>
          </div>
          <div className="intro-note"><span className="note-avatar">D</span><span>Dein digitales Notizbuch<br /><strong>für alles, was noch offen ist.</strong></span></div>
        </section>
        <form className="auth-card" onSubmit={handleAuth}>
          <div className="auth-card-icon"><Wallet size={22} /></div>
          <h2>{passwordRecovery ? 'Neues Passwort' : forgotPassword ? 'Passwort zurücksetzen' : signUp ? 'Konto erstellen' : 'Schön, dass du da bist'}</h2>
          <p>{passwordRecovery ? 'Wähle ein neues Passwort für dein Konto.' : forgotPassword ? 'Wir senden dir einen sicheren Link per E-Mail.' : signUp ? 'Erstelle dein kostenloses Konto.' : 'Melde dich an, um fortzufahren.'}</p>
          {!passwordRecovery && <label>E-Mail-Adresse<input name="email" type="email" autoComplete="email" placeholder="du@beispiel.ch" required /></label>}
          {!forgotPassword && <label>{passwordRecovery ? 'Neues Passwort' : 'Passwort'}<input name="password" type="password" autoComplete={signUp || passwordRecovery ? 'new-password' : 'current-password'} minLength={8} placeholder="Mindestens 8 Zeichen" required /></label>}
          {passwordRecovery && <label>Passwort wiederholen<input name="confirmPassword" type="password" autoComplete="new-password" minLength={8} placeholder="Passwort wiederholen" required /></label>}
          {pendingInviteToken && !passwordRecovery && <p className="auth-invitation-note">Deine Einladung ist gespeichert. Nach der Anmeldung kannst du sie bestätigen.</p>}
          {incomingInvitationError && <p className="form-error" role="alert">{incomingInvitationError}</p>}
          {authError && <p className="form-error" role="alert">{authError}</p>}
          {authMessage && <p className="auth-message" role="status">{authMessage}</p>}
          <button className="button button-primary auth-submit" disabled={authBusy}>{authBusy ? 'Einen Moment …' : passwordRecovery ? 'Passwort speichern' : forgotPassword ? 'Reset-Link senden' : signUp ? 'Kostenloses Konto erstellen' : 'Anmelden'}<span>→</span></button>
          {!passwordRecovery && !signUp && !forgotPassword && <button type="button" className="auth-link" onClick={() => { setForgotPassword(true); setAuthError(''); setAuthMessage('') }}>Passwort vergessen?</button>}
          {forgotPassword && <button type="button" className="auth-link" onClick={() => { setForgotPassword(false); setAuthError(''); setAuthMessage('') }}>Zurück zur Anmeldung</button>}
          {!forgotPassword && !passwordRecovery && <div className="auth-toggle">{signUp ? 'Schon registriert?' : 'Noch kein Konto?'} <button type="button" onClick={() => { setSignUp(!signUp); setAuthError(''); setAuthMessage('') }}>{signUp ? 'Anmelden' : 'Konto erstellen'}</button></div>}
          <div className="auth-secure"><ShieldCheck size={14} /> Verschlüsselt und sicher mit Supabase</div>
        </form>
      </div>
      <div className="auth-footer"><span>© {currentDate.getFullYear()} DebtTracker</span><span>Einfach fair bleiben.</span></div>
    </div>
  )

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Brand />
        <div className="workspace-label">MENÜ</div>
        <nav className="side-nav" aria-label="Hauptnavigation">
          {navigation.map(({ name, icon: Icon }) => <button key={name} className={page === name ? 'nav-item active' : 'nav-item'} onClick={() => setPage(name)}><Icon size={18} strokeWidth={1.8} /><span>{name}</span>{name === 'Schulden' && debts.filter((debt) => debt.status === 'pending').length > 0 && <span className="nav-count">{debts.filter((debt) => debt.status === 'pending').length}</span>}</button>)}
        </nav>
        <div className="sidebar-bottom">
          <div className="privacy-card"><div className="privacy-icon"><ShieldCheck size={17} /></div><strong>Deine Daten bleiben deine.</strong><p>Nur du und die beteiligten Personen haben Zugriff.</p></div>
          <button className="profile-button" onClick={() => setPage('Einstellungen')}><span className="profile-avatar">{user.email?.slice(0, 1).toUpperCase() ?? 'D'}</span><span className="profile-text"><strong>{user.email}</strong><small>Persönliches Konto</small></span><ChevronDown size={16} /></button>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar"><div className="breadcrumb"><span>DebtTracker</span><span className="crumb-slash">/</span><strong>{page}</strong></div><div className="top-actions"><span className="today-label">{new Intl.DateTimeFormat('de-CH', { dateStyle: 'medium' }).format(currentDate)}</span>{installPrompt && <button className="install-button" onClick={installApp}><Download size={15} /> Installieren</button>}<button className="icon-button" aria-label="Design wechseln" onClick={() => setDark(!dark)}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button><span className="top-avatar">{user.email?.slice(0, 1).toUpperCase() ?? 'D'}</span></div></header>
        <div className="page-content">
          {page === 'Übersicht' && <Dashboard debts={debts} userId={user.id} friendNames={personNames} personTotals={personTotals} totals={totals} setPage={setPage} openScanner={openScanner} openCreate={() => { setEditingDebt(null); setModalOpen(true) }} />}
          {page === 'Schulden' && <><DebtList debts={debts} userId={user.id} friendNames={displayFriendNames} openCreate={() => { setEditingDebt(null); setModalOpen(true) }} onEdit={(debt) => { setEditingDebt(debt); setModalOpen(true) }} onDelete={deleteDebt} updateStatus={updateDebtStatus} recordPayment={recordPayment} /><PrivateExternalDebtsSection debts={privateExternalDebts} contacts={externalContacts} onOpenPlans={() => setPage('Ratenzahlungen')} /></>}
          {page === 'Ratenzahlungen' && <InstallmentsPage userId={user.id} friends={friendIds.map((id) => ({ id, name: displayFriendNames[id] ?? id }))} debts={debts} externalContacts={externalContacts} privateExternalDebts={privateExternalDebts} />}
          {page === 'Freunde' && <FriendsPage friendIds={friendIds} friendNames={friendNames} friendAliases={friendAliases} invitations={invitations} inviteLink={createdInviteLink} onInvite={sendFriendInvite} onSaveAlias={saveFriendAlias} onRemoveFriend={removeFriend} />}
          {page === 'Belege' && <ReceiptsPage friends={friendIds.map((id) => ({ id, name: displayFriendNames[id] ?? id }))} externalContacts={externalContacts} scanRequest={scanRequest} onScanRequestHandled={() => setScanRequest(0)} onSave={saveReceiptDebts} onGoFriends={() => setPage('Freunde')} />}
          {page === 'Einstellungen' && <SettingsPage key={profileName} email={user.email ?? ''} profileName={profileName} onSaveName={saveProfileName} dark={dark} setDark={setDark} onExport={exportData} onSignOut={signOut} />}
        </div>
      </main>
      <nav className="mobile-nav" aria-label="Mobile Navigation">{navigation.slice(0, 5).map(({ name, icon: Icon }) => <button key={name} className={page === name ? 'mobile-nav-item active' : 'mobile-nav-item'} onClick={() => setPage(name)}><Icon size={20} /><span>{name === 'Übersicht' ? 'Start' : name === 'Ratenzahlungen' ? 'Raten' : name}</span></button>)}</nav>
      {page === 'Übersicht' && <button className="camera-fab" type="button" onClick={openScanner} aria-label="Kassenzettel scannen"><Camera size={22} strokeWidth={2} /></button>}
      {modalOpen && <DebtModal friends={friendIds.map((id) => ({ id, name: displayFriendNames[id] ?? id }))} userId={user.id} debt={editingDebt} onClose={() => { setModalOpen(false); setEditingDebt(null) }} onSubmit={createDebt} onGoFriends={() => { setModalOpen(false); setPage('Freunde') }} />}
      {(pendingInviteToken || incomingInvitationError) && <FriendInvitationDialog
        invitation={incomingInvitation}
        loading={incomingInvitationLoading}
        error={incomingInvitationError}
        busy={invitationActionBusy}
        onAccept={() => void respondToFriendInvitation(true)}
        onDecline={() => void respondToFriendInvitation(false)}
        onClose={clearPendingInvitation}
      />}
      {notice && <div className="toast" role="status">{notice}<button aria-label="Meldung schliessen" onClick={() => setNotice('')}><X size={15} /></button></div>}
    </div>
  )
}

function Brand() {
  return <div className="brand"><div className="brand-mark"><Wallet size={21} strokeWidth={2} /></div><span>debt<span className="brand-light">tracker</span><small>SWISS FINANCES, SIMPLY.</small></span></div>
}

function SetupScreen({ currentYear }: { currentYear: number }) {
  return <main className="setup-page">
    <div className="setup-top"><Brand /><span className="setup-free"><span className="live-dot" /> KOSTENLOS & PRIVAT</span></div>
    <section className="setup-hero">
      <div className="eyebrow"><span className="live-dot" /> DEIN GELD. DEIN ÜBERBLICK.</div>
      <h1>Geld unter Freunden.<br /><span>Geklärt.</span></h1>
      <p className="setup-lead">Alle offenen Beträge an einem Ort. Transparent, fair und ganz ohne unangenehme Nachfragen.</p>
      <div className="setup-card">
        <div className="setup-card-head"><span className="setup-icon"><Settings size={19} /></span><div><h2>Fast bereit für dich</h2><p>Verbinde dein kostenloses Supabase-Projekt, um loszulegen.</p></div></div>
        <ol className="setup-steps">
          <li><span>1</span><div><strong>Supabase-Projekt erstellen</strong><small>Kostenlos unter supabase.com/dashboard</small></div><Check size={16} /></li>
          <li><span>2</span><div><strong>Datenbank-Migration ausführen</strong><small>SQL aus supabase/migrations/ im SQL Editor ausführen</small></div><ChevronDown size={16} /></li>
          <li><span>3</span><div><strong>Umgebungsvariablen setzen</strong><small>URL und anon key in deiner .env.local eintragen</small></div><ChevronDown size={16} /></li>
        </ol>
        <div className="setup-callout"><CircleHelp size={17} /><span>Die Anleitung findest du vollständig in der <strong>README.md</strong>. Deine Daten bleiben privat und werden nicht mit Beispieldaten befüllt.</span></div>
      </div>
      <div className="setup-features"><span><ShieldCheck size={16} /> Privat & sicher</span><span><HandCoins size={16} /> Fair bestätigt</span><span><FileImage size={16} /> Belege scannen</span></div>
    </section>
    <footer className="setup-footer"><span>© {currentYear} DebtTracker</span><span>Entwickelt für faire Freundschaften.</span></footer>
  </main>
}

function Dashboard({ debts, userId, friendNames, personTotals, totals, setPage, openCreate, openScanner }: {
  debts: Debt[]; userId: string; friendNames: Record<string, string>; totals: { owed: number; owe: number };
  personTotals: [string, { owed: number; owe: number }][]
  setPage: (page: Page) => void; openCreate: () => void; openScanner: () => void
}) {
  const recent = debts.slice(0, 5)
  return <div className="dashboard-page">
    <div className="welcome-row"><div><div className="eyebrow">DEIN PERSÖNLICHER ÜBERBLICK</div><h1>Alles im Blick.</h1><p>Schulden fair festhalten. Freundschaften entspannt halten.</p></div><button className="button button-primary" onClick={openCreate}><Plus size={17} /> Neue Schuld erfassen</button></div>
    <section className="balance-grid">
      <article className="balance-card balance-green"><div className="balance-top"><span className="balance-label">Mir wird geschuldet</span><span className="balance-icon"><ArrowDownLeft size={18} /></span></div><strong>{money(totals.owed)}</strong><small>Bestätigte offene Beträge</small><div className="balance-spark spark-green"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div></article>
      <article className="balance-card balance-orange"><div className="balance-top"><span className="balance-label">Ich schulde</span><span className="balance-icon"><ArrowUpRight size={18} /></span></div><strong>{money(totals.owe)}</strong><small>Bestätigte offene Beträge</small><div className="balance-spark spark-orange"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div></article>
    </section>
    <section className="dashboard-lower">
      <div className="content-card transactions-card"><div className="section-heading"><div><h2>Letzte Aktivitäten</h2><p>Deine aktuellsten Schulden und Updates</p></div><button className="text-button" onClick={() => setPage('Schulden')}>Alle anzeigen <span>→</span></button></div>
        {recent.length ? <div className="transaction-list">{recent.map((debt) => <TransactionRow key={debt.id} debt={debt} userId={userId} friendNames={friendNames} />)}</div> : <EmptyState title="Noch nichts offen" text="Erfasse eine Schuld, damit ihr beide den gleichen Überblick habt." action="Erste Schuld erfassen" onClick={openCreate} />}
      </div>
      <div className="right-column">
        <div className="content-card quick-card"><div className="section-heading"><div><h2>Schnellzugriff</h2><p>Was möchtest du tun?</p></div></div><button onClick={openCreate}><span className="quick-icon quick-purple"><Plus size={17} /></span><span><strong>Schuld erfassen</strong><small>Betrag mit jemandem teilen</small></span><span className="quick-arrow">↗</span></button><button onClick={openScanner}><span className="quick-icon quick-green"><FileImage size={17} /></span><span><strong>Kassenbon scannen</strong><small>Artikel automatisch erkennen</small></span><span className="quick-arrow">↗</span></button><button onClick={() => setPage('Freunde')}><span className="quick-icon quick-blue"><Users size={17} /></span><span><strong>Freunde einladen</strong><small>Gemeinsam den Überblick halten</small></span><span className="quick-arrow">↗</span></button>{personTotals.length > 0 && <div className="person-summary"><div className="person-summary-title">OFFEN NACH PERSON</div>{personTotals.slice(0, 4).map(([id, amounts]) => { const net = amounts.owed - amounts.owe; return <div className="person-total-row" key={id}><span className="person-avatar">{(friendNames[id] ?? '?').slice(0, 1).toUpperCase()}</span><strong>{friendNames[id] || 'Freund'}</strong><span className={net > 0 ? 'amount-green' : net < 0 ? 'amount-orange' : ''}>{net === 0 ? money(0) : `${net > 0 ? '+' : '−'}${money(Math.abs(net))}`}</span></div> })}</div>}</div>
        <div className="friendly-card"><div className="friendly-spark">✳</div><span>GUT ZU WISSEN</span><h3>Fairness fängt<br />mit Klarheit an.</h3><p>Jede neue Schuld muss von der anderen Person bestätigt werden. So bleibt alles transparent.</p><div className="friendly-foot"><ShieldCheck size={15} /> Nur für euch sichtbar</div></div>
      </div>
    </section>
  </div>
}

function TransactionRow({ debt, userId, friendNames }: { debt: Debt; userId: string; friendNames?: Record<string, string> }) {
  const owe = debt.debtor_id === userId
  const personId = owe ? debt.creditor_id : debt.debtor_id
  const person = friendNames?.[personId]
  return <div className="transaction-row"><span className={`transaction-avatar ${owe ? 'avatar-orange' : 'avatar-green'}`}>{owe ? <ArrowUpRight size={17} /> : <ArrowDownLeft size={17} />}</span><div className="transaction-main"><strong>{debt.description || 'Ohne Beschreibung'}</strong><small>{person ? `${person} · ` : ''}{owe ? 'Du schuldest' : 'Dir wird geschuldet'} · {new Intl.DateTimeFormat('de-CH').format(new Date(debt.occurred_on))}</small></div><div className="transaction-amount"><strong className={owe ? 'amount-orange' : 'amount-green'}>{owe ? '−' : '+'}{money(Number(debt.amount))}</strong><StatusPill status={debt.status} /></div></div>
}

function StatusPill({ status }: { status: string }) {
  const labels: Record<string, string> = {
    pending: 'Ausstehend', confirmed: 'Bestätigt', rejected: 'Abgelehnt', paid: 'Bezahlt',
    accepted: 'Angenommen', declined: 'Abgelehnt', expired: 'Abgelaufen', revoked: 'Widerrufen',
  }
  return <span className={`status-pill status-${status}`}>{labels[status] ?? status}</span>
}

function EmptyState({ title, text, action, onClick }: { title: string; text: string; action?: string; onClick?: () => void }) {
  return <div className="empty-state"><div className="empty-icon"><Wallet size={21} /></div><strong>{title}</strong><p>{text}</p>{action && <button className="button button-secondary" onClick={onClick}><Plus size={15} />{action}</button>}</div>
}

function DebtList({ debts, userId, friendNames, openCreate, onEdit, onDelete, updateStatus, recordPayment }: {
  debts: Debt[]; userId: string; friendNames: Record<string, string>; openCreate: () => void;
  onEdit: (debt: Debt) => void; onDelete: (debt: Debt) => void
  updateStatus: (debt: Debt, status: 'confirmed' | 'rejected') => void
  recordPayment: (debtId: string, amount: number, note: string) => Promise<string | null>
}) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [detail, setDetail] = useState<Debt | null>(null)
  const visible = debts.filter((debt) => (filter === 'all' || debt.status === filter) && `${debt.description} ${debt.debtor_id} ${debt.creditor_id}`.toLowerCase().includes(search.toLowerCase()))
  return <div className="subpage"><div className="subpage-heading"><div><div className="eyebrow">TRANSAKTIONSVERLAUF</div><h1>Schulden</h1><p>Alle offenen Beträge und vergangenen Transaktionen.</p></div><button className="button button-primary" onClick={openCreate}><Plus size={17} /> Neue Schuld erfassen</button></div>
    <div className="content-card debt-table-card"><div className="table-toolbar"><label className="search-field"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Beschreibung oder Benutzer-ID suchen" /></label><select value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Nach Status filtern"><option value="all">Alle Status</option><option value="pending">Ausstehend</option><option value="confirmed">Bestätigt</option><option value="rejected">Abgelehnt</option><option value="paid">Bezahlt</option></select></div>
      {visible.length ? <div className="debt-list">{visible.map((debt) => <div key={debt.id} className="debt-row"><TransactionRow debt={debt} userId={userId} friendNames={friendNames} /><div className="debt-actions"><button className="detail-button" onClick={() => setDetail(debt)}>Details & Zahlungen</button>{debt.status === 'pending' && debt.created_by === userId && <><button className="detail-button" onClick={() => onEdit(debt)}>Bearbeiten</button><button className="reject-button" onClick={() => onDelete(debt)}>Löschen</button></>}{debt.status === 'pending' && debt.created_by !== userId && <><button className="accept-button" onClick={() => updateStatus(debt, 'confirmed')}><Check size={14} /> Bestätigen</button><button className="reject-button" onClick={() => updateStatus(debt, 'rejected')}>Ablehnen</button></>}</div></div>)}</div> : <EmptyState title="Keine passenden Schulden" text={debts.length ? 'Passe die Suche oder den Filter an.' : 'Neue Schulden erscheinen hier, sobald du sie erfasst hast.'} action={!debts.length ? 'Schuld erfassen' : undefined} onClick={openCreate} />}
    </div>
    {detail && <DebtDetailsModal debt={debts.find((debt) => debt.id === detail.id) ?? detail} friendName={friendNames[detail.debtor_id === userId ? detail.creditor_id : detail.debtor_id]} onClose={() => setDetail(null)} onPayment={recordPayment} />}
  </div>
}

function PrivateExternalDebtsSection({ debts, contacts, onOpenPlans }: {
  debts: PrivateExternalDebt[]
  contacts: ExternalContact[]
  onOpenPlans: () => void
}) {
  if (!debts.length) return null
  const contactNames = new Map(contacts.map((contact) => [contact.id, contact.name]))
  return <section className="content-card external-debts-section">
    <div className="section-heading"><div><h2>Private Schulden mit externen Kontakten</h2><p>Nur für dich sichtbar; diese Personen benötigen kein DebtTracker-Konto.</p></div></div>
    <div className="external-debt-list">{debts.map((debt) => {
      const remaining = Math.max(0, Number(debt.amount) - Number(debt.paid_amount))
      const owes = debt.direction === 'owe'
      return <article className="external-debt-row" key={debt.id}>
        <span className={`transaction-avatar ${owes ? 'avatar-orange' : 'avatar-green'}`}>{owes ? <ArrowUpRight size={17} /> : <ArrowDownLeft size={17} />}</span>
        <div className="external-debt-info"><strong>{contactNames.get(debt.contact_id) ?? 'Externe Person'} · {debt.description || 'Ohne Beschreibung'}</strong><small>{owes ? 'Du schuldest' : 'Dir wird geschuldet'} · {new Intl.DateTimeFormat('de-CH').format(new Date(debt.occurred_on))}</small></div>
        <div className="external-debt-amount"><strong>{money(remaining)}</strong><small>{debt.status === 'paid' ? 'Bezahlt' : `von ${money(Number(debt.amount))} offen`}</small></div>
        {debt.status === 'open' && <button className="detail-button" onClick={onOpenPlans}>Ratenplan</button>}
      </article>
    })}</div>
  </section>
}

function DebtDetailsModal({ debt, friendName, onClose, onPayment }: {
  debt: Debt
  friendName?: string
  onClose: () => void
  onPayment: (debtId: string, amount: number, note: string) => Promise<string | null>
}) {
  const [payments, setPayments] = useState<Payment[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!supabase) return
    const client = supabase
    let active = true
    client.from('payments').select('*').eq('debt_id', debt.id).order('created_at', { ascending: false })
      .then(({ data, error: queryError }) => {
        if (!active) return
        if (queryError) setError(`Zahlungen konnten nicht geladen werden: ${queryError.message}`)
        else setPayments((data ?? []) as Payment[])
      })
    return () => { active = false }
  }, [debt.id, refresh])
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const amount = Number(values.get('amount'))
    if (!Number.isFinite(amount) || amount <= 0) { setError('Gib einen gültigen Betrag ein.'); return }
    setBusy(true); setError('')
    const failure = await onPayment(debt.id, amount, String(values.get('note') ?? '').trim())
    setBusy(false)
    if (failure) setError(`Zahlung konnte nicht gespeichert werden: ${failure}`)
    else { setRefresh((value) => value + 1); form.reset() }
  }
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="modal-card detail-modal"><div className="modal-heading"><div><div className="eyebrow">TRANSAKTIONSDETAILS</div><h2>{debt.description || 'Ohne Beschreibung'}</h2><p>{friendName || 'Freund'} · {new Intl.DateTimeFormat('de-CH').format(new Date(debt.occurred_on))}</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
    <div className="detail-summary"><div><small>Ursprünglicher Betrag</small><strong>{money(Number(debt.amount))}</strong></div><div><small>Noch offen</small><strong>{money(Math.max(0, Number(debt.amount) - Number(debt.paid_amount)))}</strong></div><StatusPill status={debt.status} /></div>
    <div className="payment-history"><h3>Zahlungsverlauf</h3>{payments.length ? payments.map((payment) => <div className="payment-row" key={payment.id}><span className="payment-check"><Check size={13} /></span><div><strong>{money(Number(payment.amount))}</strong><small>{new Intl.DateTimeFormat('de-CH', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(payment.created_at))}{payment.note ? ` · ${payment.note}` : ''}</small></div></div>) : <p className="no-payments">Noch keine Zahlungen erfasst.</p>}</div>
    {debt.status === 'confirmed' && Number(debt.paid_amount) < Number(debt.amount) && <form className="payment-form" onSubmit={submit}><h3>Teilzahlung erfassen</h3><div className="payment-fields"><input aria-label="Zahlungsbetrag in CHF" name="amount" type="number" step="0.01" min="0.01" max={(Number(debt.amount) - Number(debt.paid_amount)).toFixed(2)} placeholder="Betrag in CHF" required /><input aria-label="Notiz zur Zahlung" name="note" maxLength={240} placeholder="Notiz (optional)" /><button className="button button-primary" disabled={busy}>{busy ? 'Speichern …' : 'Zahlung erfassen'}</button></div></form>}
    {error && <p className="form-error detail-error">{error}</p>}
  </section></div>
}

function DebtModal({ friends, userId, debt, onClose, onSubmit, onGoFriends }: {
  friends: { id: string; name: string }[]
  userId: string
  debt: Debt | null
  onClose: () => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onGoFriends: () => void
}) {
  const [direction, setDirection] = useState(debt && debt.creditor_id !== userId ? 'owe' : 'owed')
  const [today] = useState(() => new Date().toISOString().slice(0, 10))
  const otherPersonId = debt ? (debt.debtor_id === userId ? debt.creditor_id : debt.debtor_id) : ''
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><form className="modal-card" onSubmit={onSubmit}><div className="modal-heading"><div><div className="eyebrow">{debt ? 'TRANSAKTION BEARBEITEN' : 'NEUE TRANSAKTION'}</div><h2>{debt ? 'Schuld bearbeiten' : 'Schuld erfassen'}</h2><p>Die andere Person bestätigt den Betrag, bevor er zählt.</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen"><X size={18} /></button></div>
    <div className="direction-toggle"><button type="button" disabled={Boolean(debt)} className={direction === 'owed' ? 'selected' : ''} onClick={() => setDirection('owed')}><ArrowDownLeft size={16} /> Mir wird geschuldet</button><button type="button" disabled={Boolean(debt)} className={direction === 'owe' ? 'selected' : ''} onClick={() => setDirection('owe')}><ArrowUpRight size={16} /> Ich schulde</button></div><input type="hidden" name="direction" value={direction} />
    <label className="form-label">Betrag in CHF<div className="amount-input"><span>CHF</span><input name="amount" type="number" step="0.01" min="0.01" placeholder="0.00" defaultValue={debt?.amount} required /></div></label>
    <label className="form-label">Person{friends.length ? <select className="friend-select" name="person" required defaultValue={otherPersonId} disabled={Boolean(debt)}><option value="" disabled>Freund auswählen</option>{friends.map((friend) => <option key={friend.id} value={friend.id}>{friend.name}</option>)}</select> : debt ? <input value={otherPersonId} disabled readOnly /> : <span className="no-friends"><small>Du hast noch keine Freunde verknüpft.</small><button type="button" className="text-button" onClick={onGoFriends}>Freund hinzufügen →</button></span>}</label>
    <label className="form-label">Beschreibung<input name="description" placeholder="z. B. Abendessen, Konzertticket …" maxLength={240} defaultValue={debt?.description ?? ''} /></label>
    <label className="form-label">Datum<input name="date" type="date" defaultValue={debt?.occurred_on ?? today} required /></label>
    <div className="modal-foot"><button type="button" className="button button-secondary" onClick={onClose}>Abbrechen</button><button className="button button-primary" disabled={!debt && !friends.length}><Plus size={16} /> {debt ? 'Änderungen speichern' : 'Schuld erstellen'}</button></div>
  </form></div>
}

function FriendsPage({ friendIds, friendNames, friendAliases, invitations, inviteLink, onInvite, onSaveAlias, onRemoveFriend }: {
  friendIds: string[]
  friendNames: Record<string, string>
  friendAliases: Record<string, string>
  invitations: FriendInvitationSummary[]
  inviteLink: string
  onInvite: () => Promise<string | null>
  onSaveAlias: (friendId: string, alias: string) => Promise<string | null>
  onRemoveFriend: (friendId: string) => Promise<string | null>
}) {
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [inviteError, setInviteError] = useState('')
  const [openFriendMenu, setOpenFriendMenu] = useState<string | null>(null)
  const [renamingFriendId, setRenamingFriendId] = useState<string | null>(null)
  const [removingFriendId, setRemovingFriendId] = useState<string | null>(null)
  const [now, setNow] = useState(0)
  useEffect(() => {
    const initialTimer = window.setTimeout(() => setNow(Date.now()), 0)
    const interval = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
    }
  }, [])
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true); setInviteError('')
    try {
      const error = await onInvite()
      if (error) setInviteError(error)
    } catch (reason) {
      setInviteError(reason instanceof Error ? reason.message : String(reason))
    }
    finally { setBusy(false) }
  }
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(inviteLink); setCopied(true); setTimeout(() => setCopied(false), 1800) }
    catch { window.open(`https://wa.me/?text=${encodeURIComponent(inviteLink)}`, '_blank', 'noopener,noreferrer') }
  }
  const invitationStatus = (invitation: FriendInvitationSummary) => invitation.declined_at
    ? 'declined'
    : invitation.status === 'pending' && now > 0 && Date.parse(invitation.expires_at) <= now
      ? 'expired'
      : invitation.status
  const invitationDescription = (invitation: FriendInvitationSummary, status: string) => {
    if (status === 'pending') return `Läuft ab am ${new Intl.DateTimeFormat('de-CH').format(new Date(invitation.expires_at))}`
    if (status === 'declined') return 'Die Einladung wurde abgelehnt.'
    if (status === 'accepted') return 'Die Freundschaft wurde bestätigt.'
    if (status === 'expired') return 'Die Einladung ist abgelaufen.'
    return 'Die Einladung ist nicht mehr aktiv.'
  }
  return <div className="subpage"><div className="subpage-heading"><div><div className="eyebrow">GEMEINSAM ÜBERSICHT BEHALTEN</div><h1>Freunde</h1><p>Verknüpfe dich mit den Menschen, mit denen du Ausgaben teilst.</p></div></div><div className="friends-layout"><div className="content-card invite-card"><div className="friends-illustration"><Users size={25} /></div><h2>Freund einladen</h2><p>Erstelle einen persönlichen Link und teile ihn direkt. Eine Anmeldung ist zum Annehmen erforderlich; der Link ist 7 Tage gültig.</p><form className="invite-form invite-form-link-only" onSubmit={submit}><button className="button button-primary" disabled={busy}>{busy ? 'Wird erstellt …' : <><Plus size={16} /> Einladungslink erstellen</>}</button></form>{inviteError && <p className="form-error" role="alert">{inviteError}</p>}{inviteLink && <div className="invite-link-box"><strong>Einladungslink</strong><input readOnly value={inviteLink} /><button className="button button-secondary" onClick={copyLink}>{copied ? 'Kopiert!' : 'Link kopieren'}</button><a className="button button-secondary whatsapp-link" href={`https://wa.me/?text=${encodeURIComponent(inviteLink)}`} target="_blank" rel="noreferrer">Über WhatsApp teilen</a></div>}<div className="feature-notice"><ShieldCheck size={17} /><span>Der Link enthält ein zufälliges Geheimnis; nur dessen Hash wird gespeichert. Er kann einmalig angenommen werden.</span></div></div>
    <div className="content-card friends-list-card"><div className="section-heading"><div><h2>Deine Freunde</h2><p>{friendIds.length} verknüpft</p></div></div>{friendIds.length ? friendIds.map((id) => {
      const officialName = friendNames[id] || 'DebtTracker-Nutzer'
      const displayName = friendAliases[id] || officialName
      return <div key={id} className="friend-row"><span className="profile-avatar">{displayName.slice(0, 1).toUpperCase()}</span><div><strong>{displayName}</strong><small>Gemeinsame Schulden möglich</small></div><div className="friend-row-menu"><button type="button" className="icon-button" aria-label={`Aktionen für ${displayName}`} aria-haspopup="menu" aria-expanded={openFriendMenu === id} onClick={() => setOpenFriendMenu((current) => current === id ? null : id)}><MoreHorizontal size={19} /></button>{openFriendMenu === id && <div className="friend-actions-menu" role="menu"><button type="button" role="menuitem" onClick={() => { setRenamingFriendId(id); setOpenFriendMenu(null) }}>Umbenennen</button><button type="button" role="menuitem" onClick={() => { setRemovingFriendId(id); setOpenFriendMenu(null) }}>Freund entfernen</button></div>}</div></div>
    }) : <div className="friends-list-empty">Noch keine Freunde verknüpft.</div>}<div className="section-heading invite-list-heading"><div><h2>Einladungen</h2><p>Gesendete Einladungen</p></div></div>{invitations.length ? invitations.map((invite) => {
      const status = invitationStatus(invite)
      return <div key={invite.id} className="invite-row"><div><strong>{invite.invitee_email ?? 'Einladungslink'}</strong><small>{invitationDescription(invite, status)}</small></div><StatusPill status={status} /></div>
    }) : <div className="friends-list-empty">Noch keine Einladungen.</div>}</div></div>
    {renamingFriendId && <FriendAliasDialog
      key={renamingFriendId}
      officialName={friendNames[renamingFriendId] || 'DebtTracker-Nutzer'}
      currentAlias={friendAliases[renamingFriendId] ?? ''}
      onSave={(alias) => onSaveAlias(renamingFriendId, alias)}
      onClose={() => setRenamingFriendId(null)}
    />}
    {removingFriendId && <RemoveFriendDialog
      friendName={friendAliases[removingFriendId] || friendNames[removingFriendId] || 'DebtTracker-Nutzer'}
      onConfirm={async () => {
        const error = await onRemoveFriend(removingFriendId)
        if (!error) setRemovingFriendId(null)
        return error
      }}
      onClose={() => setRemovingFriendId(null)}
    />}
  </div>
}

function FriendAliasDialog({ officialName, currentAlias, onSave, onClose }: {
  officialName: string
  currentAlias: string
  onSave: (alias: string) => Promise<string | null>
  onClose: () => void
}) {
  const [alias, setAlias] = useState(currentAlias)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (value: string) => {
    setBusy(true)
    setError('')
    try {
      const message = await onSave(value)
      if (message) setError(message)
      else onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  return <div className="modal-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onClose()
  }}>
    <form className="modal-card friend-edit-modal" onSubmit={(event) => { event.preventDefault(); void save(alias) }}>
      <div className="modal-heading">
        <div><div className="eyebrow">PRIVATER ANZEIGENAME</div><h2>Freund umbenennen</h2></div>
        <button type="button" className="icon-button" aria-label="Schliessen" disabled={busy} onClick={onClose}><X size={18} /></button>
      </div>
      <p>Offizieller Name: <strong>{officialName}</strong></p>
      <label className="form-label">Mein Name für diese Person
        <input value={alias} onChange={(event) => setAlias(event.target.value)} maxLength={80} placeholder={officialName} autoFocus />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-foot">
        <button type="button" className="button button-secondary" disabled={busy || !currentAlias} onClick={() => void save('')}>Zurücksetzen</button>
        <div className="friend-dialog-actions">
          <button type="button" className="button button-secondary" disabled={busy} onClick={onClose}>Abbrechen</button>
          <button className="button button-primary" disabled={busy}>{busy ? 'Speichern …' : 'Speichern'}</button>
        </div>
      </div>
    </form>
  </div>
}

function RemoveFriendDialog({ friendName, onConfirm, onClose }: {
  friendName: string
  onConfirm: () => Promise<string | null>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const confirm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const message = await onConfirm()
      if (message) setError(message)
      else onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  return <div className="modal-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onClose()
  }}>
    <form className="modal-card friend-edit-modal" onSubmit={(event) => void confirm(event)}>
      <div className="modal-heading">
        <div><div className="eyebrow">FREUNDSCHAFT VERWALTEN</div><h2>Freund entfernen?</h2></div>
        <button type="button" className="icon-button" aria-label="Schliessen" disabled={busy} onClick={onClose}><X size={18} /></button>
      </div>
      <p><strong>{friendName}</strong> wird aus beiden Freundeslisten entfernt. Bestehende Schulden und Zahlungshistorien bleiben unverändert.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-foot">
        <button type="button" className="button button-secondary" disabled={busy} onClick={onClose}>Abbrechen</button>
        <button className="button button-primary" disabled={busy}>{busy ? 'Entfernen …' : 'Freund entfernen'}</button>
      </div>
    </form>
  </div>
}

function FriendInvitationDialog({ invitation, loading, error, busy, onAccept, onDecline, onClose }: {
    invitation: FriendInvitationPreview | null
    loading: boolean
    error: string
    busy: boolean
    onAccept: () => void
    onDecline: () => void
    onClose: () => void
}) {
    const pending = invitation?.status === 'pending'
    const title = invitation?.status === 'expired' ? 'Einladung abgelaufen' : 'Freundschaftsanfrage'
    let description = ''
    if (invitation?.status === 'pending') {
      description = `${invitation.inviter_name} möchte sich mit dir auf DebtTracker verbinden.`
    } else if (invitation?.status === 'expired') {
      description = 'Dieser Einladungslink ist abgelaufen. Bitte lass dir einen neuen Link senden.'
    } else if (invitation?.status === 'accepted') {
      description = `Dieser Link wurde bereits verwendet. Die Freundschaft mit ${invitation.inviter_name} ist bestätigt.`
    } else if (invitation?.status === 'already_friends') {
      description = `Du und ${invitation.inviter_name} seid bereits befreundet.`
    } else if (invitation?.status === 'self_invite') {
      description = 'Du kannst deine eigene Einladung nicht annehmen.'
    } else if (invitation?.status === 'declined') {
      description = 'Diese Einladung wurde bereits abgelehnt.'
    } else if (invitation?.status === 'revoked') {
      description = 'Diese Einladung wurde widerrufen oder ist nicht mehr verfügbar.'
    }

    return <div className="modal-backdrop friend-invitation-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose()
    }}>
      <section className="modal-card friend-invitation-card" role="dialog" aria-modal="true" aria-labelledby="friend-invitation-title">
        <div className="modal-heading">
          <div><div className="eyebrow">FREUNDES-EINLADUNG</div><h2 id="friend-invitation-title">{title}</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Schliessen" disabled={busy}><X size={18} /></button>
        </div>
        {loading && <p>Einladung wird sicher geprüft …</p>}
        {description && <p className="friend-invitation-description">{description}</p>}
        {pending && <p className="friend-invitation-expiry">Gültig bis {new Intl.DateTimeFormat('de-CH', { dateStyle: 'medium' }).format(new Date(invitation.expires_at))}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="modal-foot">
          {pending && <button type="button" className="button button-secondary" disabled={busy} onClick={onDecline}>Ablehnen</button>}
          {pending
            ? <button type="button" className="button button-primary" disabled={busy} onClick={onAccept}>{busy ? 'Wird verarbeitet …' : 'Einladung annehmen'}</button>
            : <button type="button" className="button button-primary" onClick={onClose}>Schliessen</button>}
        </div>
      </section>
    </div>
}

function ReceiptsPage({ friends, externalContacts, scanRequest, onScanRequestHandled, onSave, onGoFriends }: {
  friends: { id: string; name: string }[]
  externalContacts: ExternalContact[]
  scanRequest: number
  onScanRequestHandled: () => void
  onSave: (request: ReceiptSaveRequest) => Promise<string | null>
  onGoFriends: () => void
}) {
  const [text, setText] = useState('')
  const [items, setItems] = useState<ReceiptItem[]>([])
  const [file, setFile] = useState<File | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [recipientType, setRecipientType] = useState<'friend' | 'external'>('friend')
  const [friendId, setFriendId] = useState('')
  const [externalContactId, setExternalContactId] = useState('')
  const [externalContactName, setExternalContactName] = useState('')
  const [externalContactDescription, setExternalContactDescription] = useState('')
  const [direction, setDirection] = useState<'owe' | 'owed'>('owed')
  const [globalShareInput, setGlobalShareInput] = useState('50')
  const [manualShareOpen, setManualShareOpen] = useState(false)
  const [merchantName, setMerchantName] = useState('')
  const [purchasedOn, setPurchasedOn] = useState('')
  const [totalInput, setTotalInput] = useState('')
  const [editingItemId, setEditingItemId] = useState<string | null>(null)
  const [itemNameDraft, setItemNameDraft] = useState('')
  const [itemPriceDraft, setItemPriceDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const savingRef = useRef(false)
  const editingItemIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (scanRequest > 0) {
      fileRef.current?.click()
      onScanRequestHandled()
    }
  }, [onScanRequestHandled, scanRequest])

  useEffect(() => {
    if (!modalOpen) return
    const scrollY = window.scrollY
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || savingRef.current) return
      if (editingItemIdRef.current) {
        editingItemIdRef.current = null
        setEditingItemId(null)
      } else {
        setModalOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = previousOverflow
      window.scrollTo(0, scrollY)
    }
  }, [modalOpen])

  const scan = async (file?: File) => {
    if (!file) return
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      setError('Bitte wähle ein JPEG-, PNG- oder WebP-Bild unter 10 MB.')
      return
    }
    setBusy(true); setError(''); setFile(file); setItems([]); setText(''); setModalOpen(false)
    try {
      const worker = await createWorker('deu+eng')
      try {
        const result = await worker.recognize(file, {}, { blocks: true })
        const words: ReceiptOCRWord[] = (result.data.blocks ?? []).flatMap((block) =>
          block.paragraphs.flatMap((paragraph) => paragraph.lines.flatMap((line) =>
            line.words.map((word) => ({
              text: word.text,
              confidence: word.confidence,
              bbox: word.bbox,
            })),
          )),
        )
        const analysis = words.length
          ? analyzeReceiptWords(words, result.data.text)
          : analyzeReceipt(result.data.text)
        setText(result.data.text)
        setItems(analysis.items)
        setMerchantName(analysis.merchantName)
        setPurchasedOn(analysis.purchasedOn || new Date().toISOString().slice(0, 10))
        setTotalInput(analysis.totalCents === null ? '' : formatSignedCents(analysis.totalCents))
        setEditingItemId(null)
        editingItemIdRef.current = null
        setModalOpen(true)
      } finally { await worker.terminate() }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Der Beleg konnte nicht gelesen werden.')
    } finally { setBusy(false) }
  }
  const globalBasisPoints = parseShareBasisPoints(globalShareInput)
  const selectedProductCents = items.filter((item) => item.selected)
    .reduce((sum, item) => sum + (item.amountCents ?? 0), 0)
  const selectedItems = items.filter((item) => item.selected)
  const shareCents = globalBasisPoints === null
    ? 0
    : calculateShareCents(selectedProductCents, globalBasisPoints)
  const editingItem = items.find((item) => item.id === editingItemId) ?? null
  const selectedItemsAreValid = selectedItems.length > 0 && selectedItems.every((item) =>
    item.amountCents !== null && item.description.trim() && Number(item.quantity) > 0)

  const updateItem = (itemId: string, update: Partial<ReceiptItem>) => {
    setItems((current) => current.map((item) => item.id === itemId ? { ...item, ...update } : item))
  }

  const openItemEditor = (item: ReceiptItem) => {
    editingItemIdRef.current = item.id
    setEditingItemId(item.id)
    setItemNameDraft(item.description)
    setItemPriceDraft(item.amountCents === null ? '' : formatSignedCents(item.amountCents))
    setError('')
  }

  const closeItemEditor = () => {
    editingItemIdRef.current = null
    setEditingItemId(null)
  }

  const saveItemEdit = () => {
    if (!editingItem) return
    const name = itemNameDraft.trim()
    const parsedPrice = parseSignedCents(itemPriceDraft)
    if (!name || parsedPrice === null) {
      setError('Bitte gib einen Produktnamen und einen gültigen Preis ein.')
      return
    }
    if (editingItem.kind !== 'discount' && parsedPrice < 0) {
      setError('Ein Produktpreis darf nicht negativ sein. Für Rabatte verwende den Rabattposten.')
      return
    }
    const amountCents = editingItem.kind === 'discount' ? -Math.abs(parsedPrice) : parsedPrice
    updateItem(editingItem.id, {
      description: name,
      amountCents,
      unitPriceCents: editingItem.quantity === '1' ? Math.abs(amountCents) : editingItem.unitPriceCents,
      selected: true,
      kind: editingItem.kind === 'review' ? 'product' : editingItem.kind,
    })
    closeItemEditor()
    setError('')
  }

  const removeItem = (itemId: string) => {
    setItems((current) => current.filter((item) => item.id !== itemId))
    closeItemEditor()
  }

  const addManualItem = () => {
    const id = crypto.randomUUID()
    const item: ReceiptItem = {
      id, description: '', quantity: '1', unitPriceCents: null, amountCents: null,
      selected: false, shareBasisPoints: null, kind: 'review',
    }
    setItems((current) => [...current, item])
    openItemEditor(item)
  }
  const submitItems = async () => {
    if (savingRef.current) return
    savingRef.current = true
    setBusy(true); setError('')
    try {
      const parsedTotal = parseSignedCents(totalInput)
      if (!file) {
        setError('Bitte wähle zuerst einen Kassenzettel aus.')
        return
      }
      if (!selectedItemsAreValid) {
        setError('Wähle mindestens ein geprüftes Produkt mit gültigem Preis aus.')
        return
      }
      if (globalBasisPoints === null) {
        setError('Gib einen Anteil zwischen 0 und 100 % ein.')
        return
      }
      const failure = await onSave({
        recipientType,
        friendId,
        externalContactId,
        externalContactName,
        externalContactDescription,
        direction,
        globalShareBasisPoints: globalBasisPoints,
        merchantName,
        purchasedOn,
        totalCents: parsedTotal !== null && parsedTotal >= 0 ? parsedTotal : null,
        extractedText: text,
        file,
        items,
      })
      if (failure) setError(failure)
      else {
        setModalOpen(false)
        setItems([])
        setText('')
        setFile(null)
        setError('')
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Die Belege konnten nicht gespeichert werden.')
    } finally { savingRef.current = false; setBusy(false) }
  }

  const openTextAnalysis = () => {
    const analysis = analyzeReceipt(text)
    setItems(analysis.items)
    setMerchantName(analysis.merchantName)
    setPurchasedOn(analysis.purchasedOn || new Date().toISOString().slice(0, 10))
    setTotalInput(analysis.totalCents === null ? '' : formatSignedCents(analysis.totalCents))
    setModalOpen(true)
  }

  const selectedPerson = recipientType === 'friend'
    ? friendId ? `friend:${friendId}` : ''
    : externalContactId ? `contact:${externalContactId}` : 'external:new'

  const selectPerson = (value: string) => {
    if (!value) {
      setRecipientType('friend')
      setFriendId('')
      setExternalContactId('')
      setExternalContactName('')
      setExternalContactDescription('')
      return
    }
    if (value === 'friend:add') {
      onGoFriends()
      return
    }
    if (value.startsWith('friend:')) {
      setRecipientType('friend')
      setFriendId(value.slice('friend:'.length))
      setExternalContactId('')
      return
    }
    setRecipientType('external')
    setFriendId('')
    if (value.startsWith('contact:')) {
      const id = value.slice('contact:'.length)
      const contact = externalContacts.find((entry) => entry.id === id)
      setExternalContactId(id)
      setExternalContactName(contact?.name ?? '')
      setExternalContactDescription(contact?.description ?? '')
    } else {
      setExternalContactId('')
      setExternalContactName('')
      setExternalContactDescription('')
    }
  }
  return <div className="subpage">
    <div className="subpage-heading"><div><div className="eyebrow">LOKALE TEXTERKENNUNG</div><h1>Kassenbelege</h1><p>Erkenne Artikel kostenlos und lokal auf diesem Gerät.</p></div></div>
    <div className="receipts-grid">
      <div className="content-card scan-card">
        <div className="scan-icon"><FileImage size={22} /></div>
        <h2>Beleg scannen</h2>
        <p>Fotografiere einen Beleg oder wähle ein Bild aus. Das Bild wird nicht an einen OCR-Dienst hochgeladen.</p>
        <input ref={fileRef} className="visually-hidden" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(event) => {
          const selectedFile = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          void scan(selectedFile)
        }} />
        <div className="scan-actions"><button className="button button-primary" onClick={() => fileRef.current?.click()} disabled={busy}>
          {busy ? 'Wird erkannt …' : <><Camera size={16} /> Foto aufnehmen / Bild wählen</>}
        </button></div>
        <div className="privacy-note"><ShieldCheck size={16} /> Kostenlos · lokal verarbeitet · privat</div>
        {busy && <p className="ocr-progress">Der Beleg wird lokal analysiert …</p>}
        {error && !modalOpen && <p className="form-error" role="alert">{error}</p>}
      </div>
      <div className="content-card receipt-result">
        <div className="section-heading"><div><h2>Erkannter Text</h2><p>Bei Bedarf kontrollieren und erneut einlesen.</p></div></div>
        <details className="receipt-ocr-details">
          <summary>{text ? `${text.trim().split(/\s+/).length} Wörter erkannt` : 'OCR-Text ansehen oder bearbeiten'}</summary>
          <textarea value={text} onChange={(event) => setText(event.target.value)} placeholder="Nach dem Scannen erscheint der erkannte Text hier …" />
          <button className="button button-secondary" disabled={!text.trim() || busy} onClick={openTextAnalysis}>Artikel erneut erkennen</button>
        </details>
      </div>
    </div>
    {modalOpen && <div className="modal-backdrop receipt-modal-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) setModalOpen(false)
    }}>
      <section className="receipt-modal" role="dialog" aria-modal="true" aria-labelledby="receipt-modal-title">
        <header className="receipt-modal-header">
          <div className="receipt-modal-title">
            <h2 id="receipt-modal-title">Kassenzettel</h2>
          </div>
          <button type="button" className="icon-button" onClick={() => setModalOpen(false)} aria-label="Schliessen" disabled={busy}><X size={18} /></button>
        </header>
        <div className="receipt-controls">
          <div className="direction-toggle receipt-direction">
            <button type="button" className={direction === 'owe' ? 'selected' : ''} onClick={() => setDirection('owe')}>Ich schulde</button>
            <button type="button" className={direction === 'owed' ? 'selected' : ''} onClick={() => setDirection('owed')}>Mir wird geschuldet</button>
          </div>
          <div className="receipt-person-picker">
            <select className="friend-select receipt-person-select" aria-label="Person auswählen" value={selectedPerson} onChange={(event) => selectPerson(event.target.value)}>
              <option value="">Person auswählen</option>
              {friends.length > 0 && <optgroup label="DebtTracker-Freunde">{friends.map((friend) =>
                <option key={friend.id} value={`friend:${friend.id}`}>{friend.name}</option>)}</optgroup>}
              {externalContacts.length > 0 && <optgroup label="Externe Kontakte">{externalContacts.map((contact) =>
                <option key={contact.id} value={`contact:${contact.id}`}>{contact.name}</option>)}</optgroup>}
              <option value="external:new">Andere Person …</option>
              {friends.length === 0 && <option value="friend:add">Freund hinzufügen …</option>}
            </select>
          </div>
          {recipientType === 'external' && !externalContactId && <label className="form-label receipt-external-name">Name
            <input maxLength={120} value={externalContactName} onChange={(event) => setExternalContactName(event.target.value)} placeholder="Name der Person oder Organisation" />
          </label>}
        </div>
        <div className="receipt-products-heading">
          <h3>Produkte <span>{items.length}</span></h3>
          <div className="receipt-products-actions">
            <details className="receipt-meta-details">
              <summary aria-label="Belegdetails öffnen" title="Belegdetails"><ChevronDown size={16} /></summary>
              <div>
                <label className="form-label">Geschäft / Belegname
                  <input maxLength={120} value={merchantName} onChange={(event) => setMerchantName(event.target.value)} placeholder="Optional" />
                </label>
                <label className="form-label">Belegdatum
                  <input type="date" value={purchasedOn} onChange={(event) => setPurchasedOn(event.target.value)} />
                </label>
                <label className="form-label">Belegsumme (CHF)
                  <input inputMode="decimal" value={totalInput} onChange={(event) => setTotalInput(event.target.value)} placeholder="Nicht erkannt" />
                </label>
                {recipientType === 'external' && externalContactId && <p className="receipt-contact-note">{externalContactDescription}</p>}
                {recipientType === 'external' && !externalContactId && <label className="form-label">Notiz (optional)
                  <input maxLength={240} value={externalContactDescription} onChange={(event) => setExternalContactDescription(event.target.value)} placeholder="Zusätzliche Notiz" />
                </label>}
              </div>
            </details>
            <button type="button" className="icon-button receipt-add-button" onClick={addManualItem} aria-label="Produkt hinzufügen" title="Produkt hinzufügen"><Plus size={16} /></button>
          </div>
        </div>
        <div className="receipt-products">
          {items.length > 0 ? items.map((item) => (
            <div className={`receipt-product ${item.kind === 'review' ? 'needs-review' : ''}`} key={item.id}>
              <input type="checkbox" checked={item.selected} aria-label={`${item.description || 'Produkt'} auswählen`} onChange={(event) =>
                updateItem(item.id, { selected: event.target.checked })} />
              <button type="button" className="receipt-product-edit" onClick={() => openItemEditor(item)}>
                <span className="receipt-product-name">{item.kind === 'discount' ? `Rabatt · ${item.description}` : item.description || 'Unbenanntes Produkt'}</span>
                <span className="receipt-product-price">{item.amountCents === null ? 'Prüfen' : money(item.amountCents / 100)}</span>
              </button>
            </div>
          )) : <div className="receipt-products-empty">
            <strong>Keine sicheren Produkte erkannt</strong>
            <span>Füge eine Position manuell hinzu oder prüfe den OCR-Text.</span>
          </div>}
        </div>
        <footer className="receipt-sticky-footer">
          <div className="receipt-percent-presets" aria-label="Anteil auswählen">{[25, 50, 75, 100].map((value) =>
            <button type="button" key={value} className={!manualShareOpen && globalShareInput === String(value) ? 'selected' : ''} onClick={() => {
              setGlobalShareInput(String(value))
              setManualShareOpen(false)
            }}>{value}%</button>)}
            <button type="button" className={manualShareOpen ? 'selected receipt-manual-toggle' : 'receipt-manual-toggle'} aria-expanded={manualShareOpen} onClick={() => setManualShareOpen((open) => !open)}>Manuell</button>
          </div>
          {manualShareOpen && <label className="receipt-percent-input"><input inputMode="decimal" aria-label="Anteil in Prozent" value={globalShareInput} onChange={(event) => setGlobalShareInput(event.target.value)} /><span>%</span></label>}
          <div className="receipt-share-summary">
            <span>Gesamt <strong>{money(selectedProductCents / 100)}</strong></span>
            <span>Anteil <strong>{money(shareCents / 100)}</strong></span>
          </div>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button button-primary receipt-create-debt" disabled={
            busy || !file || !selectedItemsAreValid || globalBasisPoints === null || shareCents <= 0
            || (recipientType === 'friend' ? !friendId : !externalContactId && !externalContactName.trim())
          } onClick={() => void submitItems()}>{busy ? 'Wird gespeichert …' : 'Schuld erstellen'}</button>
        </footer>
      </section>
      {editingItem && <div className="receipt-item-edit-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeItemEditor()
      }}>
        <section className="receipt-item-edit" role="dialog" aria-modal="true" aria-labelledby="receipt-item-edit-title">
          <div className="receipt-item-edit-heading">
            <div><h3 id="receipt-item-edit-title">Produkt bearbeiten</h3><p>{editingItem.kind === 'review' ? 'Bitte prüfe Name und Preis.' : 'Name oder Preis anpassen.'}</p></div>
            <button type="button" className="icon-button" onClick={closeItemEditor} aria-label="Bearbeitung schliessen"><X size={18} /></button>
          </div>
          <label className="form-label">Produktname
            <input maxLength={100} value={itemNameDraft} onChange={(event) => setItemNameDraft(event.target.value)} placeholder="Produktname" />
          </label>
          <label className="form-label">Preis (CHF)
            <input inputMode="decimal" value={itemPriceDraft} onChange={(event) => setItemPriceDraft(event.target.value)} placeholder="z. B. 4.95" />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="receipt-item-edit-actions">
            <button type="button" className="button button-secondary" onClick={() => removeItem(editingItem.id)}>Produkt entfernen</button>
            <button type="button" className="button button-primary" onClick={saveItemEdit}>Übernehmen</button>
          </div>
        </section>
      </div>}
    </div>}
  </div>
}

function SettingsPage({ email, profileName, onSaveName, dark, setDark, onExport, onSignOut }: { email: string; profileName: string; onSaveName: (name: string) => Promise<string | null>; dark: boolean; setDark: (value: boolean) => void; onExport: () => void; onSignOut: () => void }) {
  const [name, setName] = useState(profileName)
  const [profileMessage, setProfileMessage] = useState('')
  const [savingName, setSavingName] = useState(false)
  const saveName = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSavingName(true); setProfileMessage('')
    const error = await onSaveName(name)
    setSavingName(false)
    setProfileMessage(error ? `Profil konnte nicht gespeichert werden: ${error}` : 'Profil gespeichert.')
  }
  return <div className="subpage"><div className="subpage-heading"><div><div className="eyebrow">DEIN KONTO</div><h1>Einstellungen</h1><p>Verwalte deine persönlichen Präferenzen.</p></div></div><div className="content-card install-hint"><Download size={18} /><div><strong>DebtTracker zum Home-Bildschirm hinzufügen</strong><small>iPhone: In Safari auf „Teilen“ → „Zum Home-Bildschirm“. Android: Browser-Menü → „Installieren“.</small></div></div><div className="settings-grid"><div className="content-card settings-card"><h2>Profil</h2><p>Dein Konto und deine persönlichen Daten.</p><div className="setting-row"><span className="profile-avatar large-avatar">{(profileName || email).slice(0, 1).toUpperCase()}</span><div><strong>{email}</strong><small>Mit Supabase Auth angemeldet</small></div></div><form className="profile-edit" onSubmit={saveName}><label className="form-label">Anzeigename<input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required placeholder="Dein Name" /></label><button className="button button-secondary" disabled={savingName}>{savingName ? 'Speichern …' : 'Profil speichern'}</button>{profileMessage && <small className={profileMessage.startsWith('Profil konnte') ? 'form-error' : 'save-success'}>{profileMessage}</small>}</form><div className="settings-divider" /><div className="setting-row"><div><strong>Währung</strong><small>Alle Beträge werden in Schweizer Franken angezeigt.</small></div><span className="currency-badge">CHF · Fr.</span></div></div>
    <div className="content-card settings-card"><h2>Darstellung</h2><p>Stelle DebtTracker so ein, wie es für dich passt.</p><button className="setting-row setting-button" onClick={() => setDark(!dark)}><div><strong>{dark ? 'Dark Mode' : 'Light Mode'}</strong><small>Darstellung für alle App-Bereiche ändern.</small></div><span className={`switch ${dark ? 'switch-on' : ''}`} /></button><div className="settings-divider" /><button className="setting-row setting-button" onClick={onExport}><div><strong>Daten exportieren</strong><small>Lade deine sichtbaren Transaktionen als JSON herunter.</small></div><FileText size={18} /></button><div className="settings-divider" /><button className="setting-row setting-button signout-row" onClick={onSignOut}><div><strong>Abmelden</strong><small>Beende deine aktuelle Sitzung.</small></div><LogOut size={18} /></button></div></div></div>
}

export default App
