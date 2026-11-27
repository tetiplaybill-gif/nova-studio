import {
  Activity,
  BookOpen,
  Copy,
  ExternalLink,
  KeyRound,
  LayoutDashboard,
  ReceiptText,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  Wallet
} from 'lucide-react'
import { type FormEvent, type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { NOVA_WEBSITE_URL } from '@shared/data/presets/nova'
import type { NovaPortalRequest, NovaPortalResult } from '@shared/ipc/schemas/nova'

import {
  microUsd,
  minorCny,
  minorUsd,
  num,
  portal,
  PORTAL_ERROR_KEYS,
  type PortalRecord,
  record,
  rows,
  shortDate,
  text
} from './novaPortal'

import './NovaCenter.css'

type Section = 'overview' | 'keys' | 'usage' | 'orders' | 'shop' | 'status'

const SECTIONS: { id: Section; icon: typeof Wallet; labelKey: string }[] = [
  { id: 'overview', icon: LayoutDashboard, labelKey: 'nova_center.section.overview' },
  { id: 'keys', icon: KeyRound, labelKey: 'nova_center.section.keys' },
  { id: 'usage', icon: Activity, labelKey: 'nova_center.section.usage' },
  { id: 'orders', icon: ReceiptText, labelKey: 'nova_center.section.orders' },
  { id: 'shop', icon: ShoppingBag, labelKey: 'nova_center.section.shop' },
  { id: 'status', icon: Sparkles, labelKey: 'nova_center.section.status' }
]

const CATEGORY_KEYS = {
  all: 'nova_center.shop.all',
  direct: 'nova_center.shop.direct',
  cdk: 'nova_center.shop.cdk',
  card: 'nova_center.shop.card',
  proxy: 'nova_center.shop.proxy'
} as const

const STATE_KEYS: Record<string, string> = {
  operational: 'nova_center.status.operational',
  degraded: 'nova_center.status.degraded',
  outage: 'nova_center.status.outage',
  closed: 'nova_center.status.closed'
}

const site = (path: string) => () => void openExternalWebsite(`${NOVA_WEBSITE_URL}${path}`)

/** Number of portal requests in flight, so the page can show one shared loading indicator. */
let inFlight = 0
const inFlightListeners = new Set<() => void>()
function trackInFlight(delta: number) {
  inFlight = Math.max(0, inFlight + delta)
  for (const listener of inFlightListeners) listener()
}
function usePortalLoading() {
  return useSyncExternalStore(
    (listener) => {
      inFlightListeners.add(listener)
      return () => inFlightListeners.delete(listener)
    },
    () => inFlight > 0
  )
}

/** Loads one portal operation and keeps its result, error and busy state together. */
function usePortal(request: NovaPortalRequest | null) {
  const [result, setResult] = useState<NovaPortalResult | null>(null)
  const [busy, setBusy] = useState(false)
  const key = request ? JSON.stringify(request) : ''
  const load = useCallback(async () => {
    if (!key) return
    setBusy(true)
    trackInFlight(1)
    try {
      setResult(await portal(JSON.parse(key) as NovaPortalRequest))
    } finally {
      trackInFlight(-1)
      setBusy(false)
    }
  }, [key])
  useEffect(() => {
    void load()
  }, [load])
  return { data: result?.ok ? result.data : null, failure: result && !result.ok ? result : null, busy, reload: load }
}

function Failure({ failure }: { failure: Extract<NovaPortalResult, { ok: false }> | null }) {
  const { t } = useTranslation()
  if (!failure) return null
  return (
    <div className="nova-center-notice" role="alert">
      <span>{failure.message || t(PORTAL_ERROR_KEYS[failure.error])}</span>
      {failure.error === 'signed_out' && (
        <button type="button" onClick={() => openSettingsTab('/settings/profile')}>
          {t('nova_center.sign_in')}
        </button>
      )}
    </div>
  )
}

function Card({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="nova-center-card">
      <header>
        <h2>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  )
}

function Overview({ onNavigate }: { onNavigate: (section: Section) => void }) {
  const { t } = useTranslation()
  const { data, failure, busy, reload } = usePortal({ op: 'overview' })
  const [code, setCode] = useState('')
  const [redeeming, setRedeeming] = useState(false)
  const siteInfo = record(data?.site)
  const api = record(data?.api)
  const wallet = record(api.wallet)
  const user = record(data?.user)

  const redeem = async (event: FormEvent) => {
    event.preventDefault()
    setRedeeming(true)
    const result = await portal({ op: 'redeem', code: code.trim() })
    setRedeeming(false)
    if (result.ok) {
      toast.success(t('nova_center.redeem.done', { amount: microUsd(result.data.credited_micro) }))
      setCode('')
      void reload()
    } else toast.error(result.message || t(PORTAL_ERROR_KEYS[result.error]))
  }

  return (
    <div className="nova-center-grid">
      {text(siteInfo.announcement) && <p className="nova-center-announcement">{text(siteInfo.announcement)}</p>}
      <Failure failure={failure} />
      {data && !data.signedIn && (
        <Card title={t('nova_center.signed_out.title')}>
          <p className="nova-center-muted">{t('nova_center.signed_out.body')}</p>
          <div className="nova-center-actions">
            <button type="button" className="primary" onClick={() => openSettingsTab('/settings/profile')}>
              {t('nova_center.sign_in')}
            </button>
            <button type="button" onClick={site('/register')}>
              {t('nova_center.create_account')}
            </button>
          </div>
        </Card>
      )}
      {data?.signedIn === true && (
        <>
          <Card
            title={t('nova_center.wallet.api')}
            action={
              <button type="button" className="primary" onClick={site('/console#funds')}>
                {t('nova_center.top_up')} <ExternalLink size={13} aria-hidden />
              </button>
            }>
            <strong className="nova-center-figure">{microUsd(wallet.available_micro)}</strong>
            <p className="nova-center-muted">
              {t('nova_center.wallet.held', { amount: microUsd(wallet.held_micro) })}
              {text(record(api.group).name) && ` · ${text(record(api.group).name)}`}
            </p>
          </Card>
          <Card
            title={t('nova_center.wallet.store')}
            action={
              <button type="button" onClick={site('/account')}>
                {t('nova_center.top_up')} <ExternalLink size={13} aria-hidden />
              </button>
            }>
            <strong className="nova-center-figure">{minorUsd(user.balance_minor)}</strong>
            <p className="nova-center-muted">{text(user.email)}</p>
          </Card>
          <Card title={t('nova_center.redeem.title')}>
            <form className="nova-center-inline" onSubmit={(event) => void redeem(event)}>
              <input
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder={t('nova_center.redeem.placeholder')}
                aria-label={t('nova_center.redeem.title')}
                maxLength={40}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="submit" className="primary" disabled={redeeming || code.trim().length < 4}>
                {t('nova_center.redeem.action')}
              </button>
            </form>
            <p className="nova-center-muted">{t('nova_center.redeem.hint')}</p>
          </Card>
          <Card title={t('nova_center.keys.title')}>
            <p className="nova-center-muted">
              {t('nova_center.keys.count', { n: rows(api.keys).length })} · {text(api.base_url)}
            </p>
            <div className="nova-center-actions">
              <button type="button" onClick={() => onNavigate('keys')}>
                {t('nova_center.keys.manage')}
              </button>
              <button type="button" onClick={() => onNavigate('usage')}>
                {t('nova_center.section.usage')}
              </button>
            </div>
          </Card>
        </>
      )}
      <Card title={t('nova_center.links.title')}>
        <div className="nova-center-links">
          <button type="button" onClick={site('/docs')}>
            <BookOpen size={14} aria-hidden /> {t('nova_center.links.docs')}
          </button>
          <button type="button" onClick={site('/models/pricing')}>
            {t('nova_center.links.pricing')}
          </button>
          <button type="button" onClick={site('/console')}>
            {t('nova_center.links.console')}
          </button>
          <button type="button" onClick={() => onNavigate('status')}>
            {t('nova_center.section.status')}
          </button>
        </div>
      </Card>
      {busy && <span className="nova-center-muted">{t('nova_center.loading')}</span>}
    </div>
  )
}

function Keys() {
  const { t, i18n } = useTranslation()
  const { data, failure, reload } = usePortal({ op: 'overview' })
  const [name, setName] = useState('')
  const [limit, setLimit] = useState('')
  const [secret, setSecret] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const keys = rows(record(data?.api).keys)

  const run = async (request: NovaPortalRequest, done: (data: PortalRecord) => void) => {
    setBusy(true)
    const result = await portal(request)
    setBusy(false)
    if (result.ok) {
      done(result.data)
      void reload()
    } else toast.error(result.message || t(PORTAL_ERROR_KEYS[result.error]))
  }

  const create = (event: FormEvent) => {
    event.preventDefault()
    void run({ op: 'key.create', name: name.trim(), spendLimitUsd: limit.trim() || null }, (created) => {
      setSecret(text(created.key))
      setName('')
      setLimit('')
    })
  }

  return (
    <div className="nova-center-stack">
      <Failure failure={failure} />
      {secret && (
        <div className="nova-center-secret" role="status">
          <p>{t('nova_center.keys.secret_once')}</p>
          <code>{secret}</code>
          <div className="nova-center-actions">
            <button
              type="button"
              className="primary"
              onClick={() =>
                void navigator.clipboard.writeText(secret).then(() => toast.success(t('nova_center.keys.copied')))
              }>
              <Copy size={13} aria-hidden /> {t('nova_center.keys.copy')}
            </button>
            <button type="button" onClick={() => setSecret(null)}>
              {t('nova_center.keys.dismiss')}
            </button>
          </div>
        </div>
      )}
      <Card title={t('nova_center.keys.create')}>
        <form className="nova-center-inline" onSubmit={create}>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('nova_center.keys.name')}
            aria-label={t('nova_center.keys.name')}
            maxLength={64}
          />
          <input
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
            placeholder={t('nova_center.keys.limit')}
            aria-label={t('nova_center.keys.limit')}
            inputMode="decimal"
            pattern="\d{1,6}(\.\d{1,2})?"
          />
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            {t('nova_center.keys.create_action')}
          </button>
        </form>
      </Card>
      <table className="nova-center-table">
        <thead>
          <tr>
            <th>{t('nova_center.keys.name')}</th>
            <th>{t('nova_center.keys.prefix')}</th>
            <th>{t('nova_center.keys.spent')}</th>
            <th>{t('nova_center.keys.last_used')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const id = text(key.id)
            const limitMicro = key.spend_limit_micro
            return (
              <tr key={id}>
                <td>
                  {text(key.name)}
                  {key.current === true && (
                    <span className="nova-center-badge">{t('nova_center.keys.this_device')}</span>
                  )}
                </td>
                <td>
                  <code>{text(key.prefix)}…</code>
                </td>
                <td>
                  {microUsd(key.spent_micro)}
                  {limitMicro != null && ` / ${microUsd(limitMicro)}`}
                </td>
                <td>{shortDate(key.last_used_at, i18n.language)}</td>
                <td className="nova-center-row-actions">
                  {key.current !== true &&
                    (confirming === id ? (
                      <>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          onClick={() => void run({ op: 'key.revoke', id }, () => setConfirming(null))}>
                          {t('nova_center.keys.confirm_revoke')}
                        </button>
                        <button type="button" onClick={() => setConfirming(null)}>
                          {t('common.cancel')}
                        </button>
                      </>
                    ) : (
                      <button type="button" onClick={() => setConfirming(id)}>
                        {t('nova_center.keys.revoke')}
                      </button>
                    ))}
                </td>
              </tr>
            )
          })}
          {data && keys.length === 0 && (
            <tr>
              <td colSpan={5} className="nova-center-muted">
                {t('nova_center.keys.empty')}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

function Usage() {
  const { t, i18n } = useTranslation()
  const [days, setDays] = useState<7 | 30 | 90>(30)
  const summary = usePortal({ op: 'usage', days })
  const requests = usePortal({ op: 'requests', page: 1 })
  const daily = rows(summary.data?.daily)
  const peak = Math.max(1, ...daily.map((day) => num(day.spend_micro)))

  return (
    <div className="nova-center-stack">
      <div className="nova-center-chips" role="group" aria-label={t('nova_center.usage.range')}>
        {([7, 30, 90] as const).map((value) => (
          <button key={value} type="button" aria-pressed={days === value} onClick={() => setDays(value)}>
            {t('nova_center.usage.days', { n: value })}
          </button>
        ))}
      </div>
      <Failure failure={summary.failure} />
      {summary.data && (
        <>
          <div className="nova-center-grid">
            <Card title={t('nova_center.usage.spend')}>
              <strong className="nova-center-figure">{microUsd(summary.data.total_spend_micro)}</strong>
            </Card>
            <Card title={t('nova_center.usage.requests')}>
              <strong className="nova-center-figure">{num(summary.data.total_requests).toLocaleString()}</strong>
            </Card>
          </div>
          <div className="nova-center-bars" aria-label={t('nova_center.usage.daily')}>
            {daily.map((day) => (
              <span
                key={text(day.day)}
                title={`${text(day.day)} · ${microUsd(day.spend_micro)} · ${num(day.requests)}`}
                style={{ height: `${Math.max(2, (num(day.spend_micro) / peak) * 100)}%` }}
              />
            ))}
          </div>
          <table className="nova-center-table">
            <thead>
              <tr>
                <th>{t('nova_center.usage.model')}</th>
                <th>{t('nova_center.usage.requests')}</th>
                <th>{t('nova_center.usage.tokens')}</th>
                <th>{t('nova_center.usage.spend')}</th>
              </tr>
            </thead>
            <tbody>
              {rows(summary.data.models).map((model) => (
                <tr key={text(model.model)}>
                  <td>{text(model.model)}</td>
                  <td>{num(model.requests).toLocaleString()}</td>
                  <td>{(num(model.prompt_tokens) + num(model.completion_tokens)).toLocaleString()}</td>
                  <td>{microUsd(model.spend_micro)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <Card
        title={t('nova_center.usage.recent')}
        action={
          <button type="button" onClick={site('/console#usage')}>
            {t('nova_center.usage.full_history')} <ExternalLink size={13} aria-hidden />
          </button>
        }>
        <table className="nova-center-table">
          <tbody>
            {rows(requests.data).map((row) => (
              <tr key={text(row.id)}>
                <td>{shortDate(row.created_at, i18n.language)}</td>
                <td>{text(row.model)}</td>
                <td>{text(row.http_status) || text(row.status)}</td>
                <td>{microUsd(row.charge_micro)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  )
}

function Orders() {
  const { t, i18n } = useTranslation()
  const orders = usePortal({ op: 'orders', page: 1 })
  const wallet = usePortal({ op: 'wallet', page: 1 })
  return (
    <div className="nova-center-stack">
      <Failure failure={orders.failure ?? wallet.failure} />
      <Card
        title={t('nova_center.orders.title')}
        action={
          <button type="button" onClick={site('/account')}>
            {t('nova_center.orders.open_site')} <ExternalLink size={13} aria-hidden />
          </button>
        }>
        <table className="nova-center-table">
          <tbody>
            {rows(orders.data).map((order) => (
              <tr key={text(order.id)}>
                <td>{text(order.number)}</td>
                <td>{text(order.title)}</td>
                <td>
                  <span className="nova-center-badge">{text(order.status)}</span>
                </td>
                <td>{minorUsd(order.total_minor)}</td>
                <td>{shortDate(order.created_at, i18n.language)}</td>
              </tr>
            ))}
            {orders.data && rows(orders.data).length === 0 && (
              <tr>
                <td className="nova-center-muted">{t('nova_center.orders.empty')}</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      <Card title={t('nova_center.orders.payments')}>
        <table className="nova-center-table">
          <tbody>
            {rows(wallet.data?.payments).map((payment) => (
              <tr key={text(payment.id)}>
                <td>{text(payment.channel)}</td>
                <td>
                  {text(payment.currency) === 'CNY' ? minorCny(payment.amount_minor) : minorUsd(payment.amount_minor)}
                </td>
                <td>
                  <span className="nova-center-badge">{text(payment.status)}</span>
                </td>
                <td>{shortDate(payment.created_at, i18n.language)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title={t('nova_center.orders.ledger')}>
        <table className="nova-center-table">
          <tbody>
            {rows(wallet.data?.entries).map((entry, index) => (
              <tr key={`${text(entry.business_key)}-${index}`}>
                <td>{text(entry.description) || text(entry.type)}</td>
                <td className={num(entry.delta_minor) < 0 ? 'negative' : 'positive'}>{minorUsd(entry.delta_minor)}</td>
                <td>{minorUsd(entry.balance_after)}</td>
                <td>{shortDate(entry.created_at, i18n.language)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  )
}

function Shop() {
  const { t } = useTranslation()
  const [category, setCategory] = useState<keyof typeof CATEGORY_KEYS>('all')
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const { data, failure, busy } = usePortal({
    op: 'products',
    category: category === 'all' ? undefined : category,
    q: search || undefined,
    page
  })
  const products = rows(data)
  const lastPage = Math.max(1, num(data?.last_page))
  return (
    <div className="nova-center-stack">
      <div className="nova-center-toolbar">
        <div className="nova-center-chips" role="group" aria-label={t('nova_center.shop.categories')}>
          {(Object.keys(CATEGORY_KEYS) as (keyof typeof CATEGORY_KEYS)[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={category === key}
              onClick={() => {
                setCategory(key)
                setPage(1)
              }}>
              {t(CATEGORY_KEYS[key])}
            </button>
          ))}
        </div>
        <form
          className="nova-center-inline"
          onSubmit={(event) => {
            event.preventDefault()
            setSearch(query.trim())
            setPage(1)
          }}>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('nova_center.shop.search')}
            aria-label={t('nova_center.shop.search')}
            maxLength={100}
          />
        </form>
      </div>
      <Failure failure={failure} />
      <div className="nova-center-products">
        {products.map((product) => (
          <article key={text(product.id)} className="nova-center-product">
            <span className="nova-center-muted">{text(product.brand)}</span>
            <h3>{text(product.name)}</h3>
            {text(product.description) && <p className="nova-center-muted">{text(product.description)}</p>}
            <footer>
              <strong>{minorUsd(product.price_minor)}</strong>
              {num(product.cny_minor) > 0 && <span className="nova-center-muted">{minorCny(product.cny_minor)}</span>}
              <button type="button" className="primary" disabled={product.available === false} onClick={site('/shop')}>
                {product.available === false ? t('nova_center.shop.sold_out') : t('nova_center.shop.buy')}
              </button>
            </footer>
          </article>
        ))}
        {data && !busy && products.length === 0 && <p className="nova-center-muted">{t('nova_center.shop.empty')}</p>}
      </div>
      {lastPage > 1 && (
        <div className="nova-center-actions">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            {t('common.previous')}
          </button>
          <span className="nova-center-muted">
            {page} / {lastPage}
          </span>
          <button type="button" disabled={page >= lastPage} onClick={() => setPage(page + 1)}>
            {t('common.next')}
          </button>
        </div>
      )}
    </div>
  )
}

function Status() {
  const { t } = useTranslation()
  const { data, failure } = usePortal({ op: 'status' })
  const windows = [
    ['last_hour', 'nova_center.status.last_hour'],
    ['last_24_hours', 'nova_center.status.last_day']
  ] as const
  const state = text(data?.state)
  return (
    <div className="nova-center-stack">
      <Failure failure={failure} />
      {data && (
        <>
          <div className="nova-center-state" data-state={state}>
            <span aria-hidden />
            {t(STATE_KEYS[state] ?? 'nova_center.status.unknown')}
          </div>
          <div className="nova-center-grid">
            {windows.map(([key, labelKey]) => {
              const span = record(data[key])
              return (
                <Card key={key} title={t(labelKey)}>
                  <strong className="nova-center-figure">
                    {span.success_rate == null ? '—' : `${num(span.success_rate)}%`}
                  </strong>
                  <p className="nova-center-muted">
                    {t('nova_center.status.detail', {
                      requests: num(span.requests).toLocaleString(),
                      ttft: span.ttft_ms == null ? '—' : `${num(span.ttft_ms)} ms`
                    })}
                  </p>
                </Card>
              )
            })}
          </div>
          <table className="nova-center-table">
            <thead>
              <tr>
                <th>{t('nova_center.usage.model')}</th>
                <th>{t('nova_center.usage.requests')}</th>
                <th>{t('nova_center.status.success')}</th>
                <th>{t('nova_center.status.ttft')}</th>
              </tr>
            </thead>
            <tbody>
              {rows(data.models).map((model) => (
                <tr key={text(model.model)}>
                  <td>{text(model.model)}</td>
                  <td>{num(model.requests).toLocaleString()}</td>
                  <td>{model.success_rate == null ? '—' : `${num(model.success_rate)}%`}</td>
                  <td>{model.ttft_ms == null ? '—' : `${num(model.ttft_ms)} ms`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

/** cdkai.cc account, API console, shop and service status inside NOVA Studio. */
export default function NovaCenterPage() {
  const { t } = useTranslation()
  const [section, setSection] = useState<Section>('overview')
  const [generation, setGeneration] = useState(0)
  const loading = usePortalLoading()
  const content = {
    overview: <Overview onNavigate={setSection} />,
    keys: <Keys />,
    usage: <Usage />,
    orders: <Orders />,
    shop: <Shop />,
    status: <Status />
  }[section]
  return (
    <ToolWorkbench
      surface="nova.center"
      title={t('nova_center.title')}
      icon={Wallet}
      actions={
        <button
          type="button"
          className="nova-center-refresh"
          aria-busy={loading || undefined}
          onClick={() => setGeneration((value) => value + 1)}>
          <RefreshCw size={14} aria-hidden className={loading ? 'motion-safe:animate-spin' : undefined} />
          {t('nova_center.refresh')}
        </button>
      }>
      <div className="nova-center" aria-busy={loading || undefined}>
        {loading && <div className="nova-center-progress" role="progressbar" aria-label={t('nova_center.loading')} />}
        <nav className="nova-center-nav" aria-label={t('nova_center.title')}>
          {SECTIONS.map(({ id, icon: Icon, labelKey }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? 'page' : undefined}
              onClick={() => setSection(id)}>
              <Icon size={15} aria-hidden />
              {t(labelKey)}
            </button>
          ))}
        </nav>
        <div className="nova-center-body" key={`${section}-${generation}`}>
          {content}
        </div>
      </div>
    </ToolWorkbench>
  )
}
