/**
 * User Provider table schema
 *
 * Core principle: One Provider instance = One apiHost (1:1 relationship)
 * One apiHost can have multiple API Keys (1:N relationship)
 *
 * Relationship with preset providers:
 * - presetProviderId links to catalog preset provider for inherited config
 * - If presetProviderId is null, this is a fully custom provider
 *
 */

import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { protectedJson } from '@main/services/credentialVault/codec'
import type { EndpointType } from '@shared/data/types/model'
import type { ApiKeyEntry, AuthConfig, EndpointConfigOverride, ProviderSettings } from '@shared/data/types/provider'

import { createUpdateTimestamps, orderKeyColumns, orderKeyIndex } from './_columnHelpers'

/**
 * Main-only persisted provider endpoint delta.
 *
 * `adapterFamily` is legacy migration provenance for custom v1 relay
 * providers. It is deliberately absent from the shared renderer write DTO so
 * ordinary settings PATCHes cannot create, replace, or clear the routing hint.
 */
export type StoredEndpointConfigOverride = EndpointConfigOverride & {
  adapterFamily?: string
}

export const userProviderTable = sqliteTable(
  'user_provider',
  {
    providerId: text().primaryKey(),

    /** Associated preset provider ID (optional)
     * Links to catalog provider for inherited API format and defaults
     * If null, this is a fully custom provider requiring manual endpoint config
     */
    presetProviderId: text(),

    name: text().notNull(),

    /**
     * Preset/bundled logo reference (`icon:<providerId>` ref), or null for
     * preset providers that render a bundled icon by id. Holds an icon key /
     * ref only — never a remote URL or data URL. A user-uploaded custom logo
     * has no key here: it lives solely in the `provider_logo_file_ref` table
     * (the single source of truth), resolved back via `getSingleFileRefId`.
     */
    logoKey: text('logo_key'),

    /** User endpoint overrides plus the legacy adapter-family hint. Registry facts resolve at read time. */
    endpointConfigs: protectedJson<Partial<Record<EndpointType, StoredEndpointConfigOverride>>>(
      'endpoint_configs',
      'user_provider.endpoint_configs'
    ),

    /** Default text generation endpoint (when supporting multiple) */
    defaultChatEndpoint: text().$type<EndpointType>(),

    /** API Keys array */
    apiKeys: protectedJson<ApiKeyEntry[]>('api_keys', 'user_provider.api_keys').default(sql`'[]'`),

    /** Unified auth configuration for different auth methods */
    authConfig: protectedJson<AuthConfig>('auth_config', 'user_provider.auth_config'),

    /** Provider-specific settings as JSON */
    providerSettings: protectedJson<ProviderSettings>('provider_settings', 'user_provider.provider_settings'),

    /** Whether this provider is enabled */
    isEnabled: integer({ mode: 'boolean' }).notNull().default(false),

    /** Fractional-indexing order key used by standard reorder endpoints */
    ...orderKeyColumns,

    ...createUpdateTimestamps
  },
  (t) => [
    index('user_provider_preset_idx').on(t.presetProviderId),
    index('user_provider_enabled_idx').on(t.isEnabled),
    orderKeyIndex('user_provider')(t)
  ]
)

// Export table type
export type UserProviderRow = typeof userProviderTable.$inferSelect
export type InsertUserProviderRow = typeof userProviderTable.$inferInsert
