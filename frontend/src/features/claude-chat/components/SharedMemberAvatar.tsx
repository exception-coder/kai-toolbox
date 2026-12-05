import { cn } from '@/lib/utils'
import avatars from './shared-member-avatars.webp'

export function SharedMemberAvatar({ userId, className }: { userId: number; className?: string }) {
  // Assign the same animal throughout Forge without storing or displaying additional profile data.
  const tile = ((userId % 9) * 7 + 2) % 9
  return <span aria-hidden="true" className={cn('inline-block size-6 shrink-0 rounded-full bg-muted bg-no-repeat', className)}
    style={{
      backgroundImage: `url("${avatars}")`,
      backgroundSize: '300% 300%',
      backgroundPosition: `${(tile % 3) * 50}% ${Math.floor(tile / 3) * 50}%`,
    }} />
}
