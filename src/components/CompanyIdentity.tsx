import { companyConfig, getDunsDisplay } from '../config/company'

interface CompanyIdentityProps {
  variant: 'footer' | 'legal'
}

export function CompanyIdentity({ variant }: CompanyIdentityProps) {
  const duns = getDunsDisplay()

  return (
    <div className={`company-identity company-identity-${variant}`}>
      <p className="company-identity-name">{companyConfig.legalName}</p>
      <dl>
        <div className="company-identity-identifiers">
          <dt>CIN</dt>
          <dd>{companyConfig.cin}</dd>
          {duns && (
            <>
              <dt>D-U-N-S Number</dt>
              <dd>{duns}</dd>
            </>
          )}
        </div>
        <div>
          <dt>Registered address</dt>
          <dd><address>{companyConfig.registeredAddress}</address></dd>
        </div>
        <div>
          <dt>Website</dt>
          <dd><a href={companyConfig.website}>{companyConfig.website.replace(/^https?:\/\//, '')}</a></dd>
        </div>
      </dl>
    </div>
  )
}
