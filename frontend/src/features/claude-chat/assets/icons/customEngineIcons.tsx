import type { SVGProps } from 'react'
import { cn } from '@/lib/utils'
import hermesLogoUrl from './hermes-logo.png'

/**
 * ZCode / Z.ai 官方几何 Z 品牌图标（来源：z-cdn.chatglm.cn/z-ai/static/logo.svg）。
 */
export function ZCodeBrandIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      role="img"
      viewBox="4 4 22 22"
      fill="currentColor"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="M15.47,7.1l-1.3,1.85c-0.2,0.29-0.54,0.47-0.9,0.47h-7.1V7.09C6.16,7.1,15.47,7.1,15.47,7.1z" />
      <polygon points="24.3,7.1 13.14,22.91 5.7,22.91 16.86,7.1" />
      <path d="M14.53,22.91l1.31-1.86c0.2-0.29,0.54-0.47,0.9-0.47h7.09v2.33H14.53z" />
    </svg>
  )
}

/**
 * Hermes Agent 官方图标（来源：Nous Research hermes-agent 桌面端官方资源）。
 */
export function HermesBrandIcon({ className }: { className?: string }) {
  return (
    <img
      src={hermesLogoUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn('inline-block object-contain', className)}
    />
  )
}
