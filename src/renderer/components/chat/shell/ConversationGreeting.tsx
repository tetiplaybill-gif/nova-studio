import './prismConversation.css'
import { Avatar, AvatarFallback, AvatarImage, EmojiIcon } from '@cherrystudio/ui'
import { isEmoji } from '@renderer/utils/naming'

export interface ConversationGreetingProps {
  avatar?: string
  name?: string
  title: string
}

/** Sits with the real composer in the centered start surface. */
export function ConversationGreeting({ avatar, name, title }: ConversationGreetingProps) {
  return (
    <header data-testid="conversation-greeting" className="prism-greeting">
      <div className="prism-greeting-identity">
        {avatar ? (
          isEmoji(avatar) ? (
            <EmojiIcon emoji={avatar} size={16} />
          ) : (
            <Avatar className="size-4">
              <AvatarImage className="size-full object-cover" src={avatar} />
              <AvatarFallback />
            </Avatar>
          )
        ) : (
          <span className="prism-greeting-star" aria-hidden="true">
            ✦
          </span>
        )}
        {name && <span>{name}</span>}
      </div>
      <h2>{title}</h2>
    </header>
  )
}
export default ConversationGreeting
