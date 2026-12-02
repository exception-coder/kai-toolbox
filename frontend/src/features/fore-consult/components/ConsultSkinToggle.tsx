import { useState, type CSSProperties } from 'react'
import { Palette } from 'lucide-react'
import '../styles/consult-skins.css'

export type ConsultSkin = 'forge' | 'glass' | 'paper' | 'sage' | 'slate'

const VALID_SKINS: readonly ConsultSkin[] = ['forge', 'glass', 'paper', 'sage', 'slate']

export const CONSULT_SKIN_OPTIONS: ReadonlyArray<{
  id: ConsultSkin
  label: string
  ariaLabel: string
  description: string
  bg: string
  accent: string
}> = [
  { id: 'forge', label: 'Forge 风格', ariaLabel: 'Forge 风格', description: '现代冷灰蓝白，清晰利落', bg: '#f3f6fb', accent: '#4f46e5' },
  { id: 'glass', label: '极光玻璃', ariaLabel: '极光玻璃风格', description: '弥散渐变与通透磨砂玻璃', bg: '#e0f2fe', accent: '#0284c7' },
  { id: 'paper', label: '暖纸工坊', ariaLabel: '暖纸工坊风格', description: '温润米白羊皮纸，护眼阅读', bg: '#f5efe3', accent: '#b45309' },
  { id: 'sage', label: '森系薄荷', ariaLabel: '森系薄荷风格', description: '淡翡翠与森林绿，清爽解压', bg: '#eaf4ef', accent: '#059669' },
  { id: 'slate', label: '深空暗夜', ariaLabel: '深空暗夜风格', description: '午夜深石板底色，沉浸护眼', bg: '#0f172a', accent: '#38bdf8' },
]

// 新偏好版本统一启用 Forge 默认值，不继承旧版玻璃选择；之后仍尊重个人选择。
const STORAGE_KEY = 'toolbox.fore-consult.skin.v2'

/** 仅保存本浏览器的外观偏好，不参与咨询对象、权限或服务端配置。 */
export function useConsultSkin() {
  const [skin, setSkin] = useState<ConsultSkin>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY) as ConsultSkin | null
      return saved && VALID_SKINS.includes(saved) ? saved : 'forge'
    } catch {
      return 'forge'
    }
  })
  const [remembered, setRemembered] = useState(true)

  function selectSkin(next: ConsultSkin) {
    setSkin(next)
    try { localStorage.setItem(STORAGE_KEY, next); setRemembered(true) }
    catch { setRemembered(false) }
  }

  function toggleSkin() {
    selectSkin(skin === 'forge' ? 'glass' : 'forge')
  }

  return { skin, selectSkin, toggleSkin, remembered }
}

export function ConsultSkinToggle({ skin, onToggle, onSelect, remembered }: {
  skin: ConsultSkin
  onToggle: () => void
  onSelect?: (next: ConsultSkin) => void
  remembered: boolean
}) {
  if (!onSelect) {
    return (
      <button type="button" className="fc-skin-toggle" aria-label="Forge 风格"
        aria-pressed={skin === 'forge'} onClick={onToggle}
        title={`${skin === 'forge' ? '切回极光玻璃风格' : '切换为 Forge 全站风格'}；${remembered ? '仅改变外观，本地记住选择' : '浏览器禁止保存偏好，本次选择仍生效'}`}>
        <Palette className="size-3.5" />
        <span>Forge 风格</span>
        {!remembered && <span role="status" className="text-[10px]">仅本次</span>}
      </button>
    )
  }

  return (
    <div className="fc-skin-picker" role="group" aria-label="界面风格">
      <div className="fc-skin-picker-label">
        <Palette className="size-3.5" aria-hidden="true" />
        <span>界面风格</span>
        {!remembered && <span role="status" className="ml-auto text-[10px]">仅本次</span>}
      </div>
      <div className="fc-skin-grid">
        {CONSULT_SKIN_OPTIONS.map((option) => {
          const active = skin === option.id
          return (
            <button
              key={option.id}
              type="button"
              className="fc-skin-option"
              aria-label={option.ariaLabel}
              aria-pressed={active}
              title={option.description}
              onClick={() => {
                if (option.id === 'forge' && active) onToggle()
                else onSelect(option.id)
              }}
            >
              <span
                className="fc-skin-swatch"
                style={{ background: option.bg, '--swatch-accent': option.accent } as CSSProperties}
                aria-hidden="true"
              />
              <span className="truncate">{option.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
