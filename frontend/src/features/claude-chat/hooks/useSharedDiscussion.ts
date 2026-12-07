import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '@/lib/auth'
import { getDiscussion, type DiscussionMessage } from '../sessionSharingApi'

export function useSharedDiscussion(sessionId: string, enabled: boolean) {
  const { user } = useAuth()
  const [archive, setArchive] = useState<{ owner?: number; items: DiscussionMessage[]; nextBefore: number | null }>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const latest = useQuery({
    queryKey: ['shared-discussion', sessionId, user?.userId],
    queryFn: () => getDiscussion(sessionId), enabled, retry: false, refetchInterval: 4_000,
  })
  const earlier = archive && archive.owner === user?.userId ? archive : undefined
  const cursor = earlier ? earlier.nextBefore : latest.data?.nextBefore
  const older = async () => {
    if (loading || !cursor) return
    setLoading(true)
    setError(false)
    try {
      const page = await getDiscussion(sessionId, cursor)
      setArchive({ owner: user?.userId, items: [...page.items, ...(earlier?.items ?? [])], nextBefore: page.nextBefore })
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }
  const messages = useMemo(() => enabled && latest.data && !latest.error
    ? Array.from(new Map([...(earlier?.items ?? []), ...latest.data.items].map(message => [message.id, message])).values())
    : [], [enabled, latest.data, latest.error, earlier])
  return { messages, cursor, older, loading, error: error || Boolean(latest.error), refresh: latest.refetch,
    enabled: latest.data?.enabled, imagesSupported: latest.data?.imagesSupported === true }
}
