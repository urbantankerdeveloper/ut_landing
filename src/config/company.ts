export interface CompanyConfig {
  readonly legalName: string
  readonly brandName: string
  readonly cin: string
  readonly website: string
  readonly registeredAddress: string
  readonly supportPhone: string
  readonly emails: {
    readonly support: string
    readonly grievance: string
    readonly sales: string
  }
  readonly duns: string
  readonly showRegisteredMark: boolean
}

export const companyConfig: CompanyConfig = Object.freeze({
  legalName: 'URBAN TANKER PRIVATE LIMITED',
  brandName: 'URBAN TANKER (UrbanTanker)',
  cin: 'U36000TN2026PTC198593',
  website: 'https://www.urbantanker.in',
  registeredAddress: 'No.46 Keertika Palace, 2 Floor, Sree Ambal Nagar, Pallikaranai, Tambaram, Kanchipuram - 600100, Tamil Nadu, India',
  supportPhone: '+91 8220015521',
  emails: Object.freeze({
    support: 'support@urbantanker.in',
    grievance: 'grievance@urbantanker.in',
    sales: 'sales@urbantanker.in',
  }),
  duns: import.meta.env.VITE_COMPANY_DUNS ?? '',
  showRegisteredMark: false,
})

export function normalizeDuns(value: string | undefined): string | null {
  const normalized = (value ?? '').replace(/[\s-]/g, '')
  return /^\d{9}$/.test(normalized) ? normalized : null
}

export function formatDuns(value: string | undefined): string | null {
  const normalized = normalizeDuns(value)
  if (!normalized) return null
  return `${normalized.slice(0, 2)}-${normalized.slice(2, 5)}-${normalized.slice(5)}`
}

let dunsWarningLogged = false

export function getDunsDisplay(value: string | undefined = companyConfig.duns): string | null {
  const formatted = formatDuns(value)
  if (!formatted && import.meta.env.DEV && !dunsWarningLogged) {
    dunsWarningLogged = true
    console.warn('VITE_COMPANY_DUNS is missing or invalid. D-U-N-S details will not be displayed.')
  }
  return formatted
}

export function getOrganizationJsonLd(config: CompanyConfig = companyConfig) {
  const duns = normalizeDuns(config.duns)
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: config.brandName,
    legalName: config.legalName,
    url: config.website,
    logo: `${config.website}/urban-tanker-wordmark.webp`,
    identifier: {
      '@type': 'PropertyValue',
      propertyID: 'CIN',
      value: config.cin,
    },
    taxID: config.cin,
    ...(duns ? { duns } : {}),
    address: {
      '@type': 'PostalAddress',
      streetAddress: 'No.46 Keertika Palace, 2 Floor, Sree Ambal Nagar, Pallikaranai',
      addressLocality: 'Tambaram',
      addressRegion: 'Tamil Nadu',
      postalCode: '600100',
      addressCountry: 'IN',
    },
    contactPoint: [
      {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        telephone: config.supportPhone,
        email: config.emails.support,
        areaServed: 'IN',
      },
      {
        '@type': 'ContactPoint',
        contactType: 'grievance',
        email: config.emails.grievance,
      },
      {
        '@type': 'ContactPoint',
        contactType: 'sales',
        email: config.emails.sales,
      },
    ],
  }
}
