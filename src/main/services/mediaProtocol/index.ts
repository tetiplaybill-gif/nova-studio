/**
 * In-memory binary media served to renderers over the `cherry-media://` scheme.
 * This barrel is the module's only public door.
 */
export { DISK_MEDIA_DECLARATION } from './diskMedia'
export { MediaProtocolService } from './MediaProtocolService'
export { CHERRY_MEDIA_SCHEME_DECLARATION } from './registerSchemes'
export { CHERRY_MEDIA_SCHEME, MediaKind } from './types'
