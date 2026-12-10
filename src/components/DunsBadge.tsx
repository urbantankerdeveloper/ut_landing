import { companyConfig, getDunsDisplay } from '../config/company'

export function DunsBadge() {
  const duns = getDunsDisplay()
  if (!duns) return null

  const label = `D-U-N-S Number: ${duns}`

  return (
    <span
      className={`ut-duns${companyConfig.showRegisteredMark ? ' ut-duns-registered' : ''}`}
      aria-label={label}
      data-registered-mark={companyConfig.showRegisteredMark || undefined}
    >
      {label}
    </span>
  )
}
