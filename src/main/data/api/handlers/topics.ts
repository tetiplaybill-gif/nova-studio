/**
 * Topic API Handlers
 *
 * Implements all topic-related API endpoints including:
 * - Cursor-paginated topic list with optional name search
 * - Topic CRUD operations
 * - Topic path duplication
 * - Active node switching for branch navigation
 * - Scoped reorder (single + batch) via OrderEndpoints
 */

import { topicService } from '@data/services/TopicService'
import { OrderBatchRequestSchema, OrderRequestSchema } from '@shared/data/api/schemas/_endpointHelpers'
import {
  CreateTopicSchema,
  DeleteTopicQuerySchema,
  DuplicateTopicSchema,
  LatestTopicQuerySchema,
  ListTopicsQuerySchema,
  MoveTopicSchema,
  MoveTopicsToFolderSchema,
  ReuseOrCreateTopicSchema,
  SetActiveNodeSchema,
  TopicFolderNameSchema,
  type TopicFolderSchemas,
  type TopicSchemas,
  UpdateTopicSchema
} from '@shared/data/api/schemas/topics'
import type { HandlersFor } from '@shared/data/api/types'

export const topicHandlers: HandlersFor<TopicSchemas & TopicFolderSchemas> = {
  '/topic-folders': {
    GET: async () => topicService.listFolders(),
    POST: async ({ body }) => topicService.saveFolder(TopicFolderNameSchema.parse(body).name)
  },
  '/topic-folders/:id': {
    PATCH: async ({ params, body }) => topicService.saveFolder(TopicFolderNameSchema.parse(body).name, params.id),
    DELETE: async ({ params }) => topicService.removeFolder(params.id)
  },
  '/topics/folder:batch': {
    PATCH: async ({ body }) => topicService.moveToFolder(MoveTopicsToFolderSchema.parse(body))
  },
  '/topics': {
    GET: async ({ query }) => {
      const parsed = ListTopicsQuerySchema.parse(query ?? {})
      return topicService.listByCursor(parsed)
    },

    POST: async ({ body }) => {
      const parsed = CreateTopicSchema.parse(body)
      return topicService.create(parsed)
    }
  },

  '/topics/latest': {
    GET: async ({ query }) => {
      const parsed = LatestTopicQuerySchema.parse(query ?? {})
      return { topic: topicService.getLatestActive(parsed) }
    }
  },

  '/topics/reusable-placeholder': {
    POST: async ({ body }) => {
      const parsed = ReuseOrCreateTopicSchema.parse(body)
      return topicService.reuseOrCreatePlaceholder(parsed)
    }
  },

  '/topics/:id': {
    GET: async ({ params }) => {
      return topicService.getById(params.id)
    },

    PATCH: async ({ params, body }) => {
      const parsed = UpdateTopicSchema.parse(body)
      return topicService.update(params.id, parsed)
    },

    DELETE: async ({ params, query }) => {
      DeleteTopicQuerySchema.parse(query)
      topicService.delete(params.id, { permanent: true })
      return undefined
    }
  },

  '/topics/:id/restore': {
    POST: async ({ params }) => topicService.restore(params.id)
  },

  '/topics/:id/move': {
    POST: async ({ params, body }) => {
      const parsed = MoveTopicSchema.parse(body)
      return topicService.move(params.id, parsed)
    }
  },

  '/topics/:id/active-node': {
    PUT: async ({ params, body }) => {
      const parsed = SetActiveNodeSchema.parse(body)
      return topicService.setActiveNode(params.id, parsed.nodeId)
    }
  },

  '/topics/:id/duplicate': {
    POST: async ({ params, body }) => {
      const parsed = DuplicateTopicSchema.parse(body)
      return topicService.duplicate(params.id, parsed)
    }
  },
  '/topics/:id/order': {
    PATCH: async ({ params, body }) => {
      const parsed = OrderRequestSchema.parse(body)
      topicService.reorder(params.id, parsed)
      return undefined
    }
  },

  '/topics/order:batch': {
    PATCH: async ({ body }) => {
      const parsed = OrderBatchRequestSchema.parse(body)
      topicService.reorderBatch(parsed.moves)
      return undefined
    }
  }
}
