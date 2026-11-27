import './prismConversation.css'
import { PrismSparkle } from '@renderer/components/PrismSparkle/PrismSparkle'

export interface ConversationGreetingProps {
  avatar?: string
  name?: string
  title: string
}

/** Sits with the real composer in the centered start surface. */
/** Prism look: the spectral sparkle always leads the greeting; `avatar` stays in the props for callers. */
export function ConversationGreeting({ name, title }: ConversationGreetingProps) {
  return (
    <header data-testid="conversation-greeting" className="prism-greeting">
      <div className="prism-greeting-identity">
        <PrismSparkle size={18} className="prism-greeting-star" />
        {name && <span>{name}</span>}
      </div>
      <h2>{title}</h2>
    </header>
  )
}
export default ConversationGreeting
