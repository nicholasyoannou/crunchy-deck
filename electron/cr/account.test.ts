import { describe, expect, it } from 'vitest'
import { buildMembershipInfo, isSubscriptionOnHold } from './account.js'

describe('isSubscriptionOnHold (/subs/v4/accounts/{id}/subscriptions)', () => {
  it('flags a current subscription whose payment is on hold', () => {
    // Shape from a real web HAR: renewal failed, invoice pending, v3 still says is_active.
    const v4 = { subscriptions: [{ current: true, status: 'hold', plan: { sku: 'cr_premium.1_month', onHold: true, inGrace: false } }] }
    expect(isSubscriptionOnHold(v4)).toBe(true)
  })

  it('is false for an active subscription and null when the payload is unusable', () => {
    expect(isSubscriptionOnHold({ subscriptions: [{ current: true, status: 'active', plan: { onHold: false } }] })).toBe(false)
    expect(isSubscriptionOnHold({ subscriptions: [] })).toBe(false)
    expect(isSubscriptionOnHold(null)).toBe(null)
  })
})

describe('account membership & subscription parsing', () => {
  it('parses full Mega Fan monthly subscription details from subsV3 + subsV1 + me', () => {
    const info = buildMembershipInfo({
      jwtBenefits: ['catalog', 'concurrent_streams.4', 'cr_premium', 'no_ads', 'offline_viewing', 'simulcast'],
      me: { email: 'user@example.com', email_verified: true, created: '2023-06-15T12:00:00Z' },
      profile: { profile_name: 'Bobross', avatar: '' },
      subsV3: {
        sku: 'cr.mega_fan.monthly',
        source: 'apple',
        nextRenewalDate: '2027-01-12T00:00:00Z',
        activeFreeTrial: false,
        status: 'active'
      },
      subsV1: {
        items: [{ subscription_country: 'GB', benefits: ['game_vault'] }]
      }
    })

    expect(info).toMatchObject({
      premium: true,
      planName: 'Mega Fan',
      planType: 'Monthly',
      status: 'Active',
      biller: 'Apple',
      nextRenewalDate: '2027-01-12T00:00:00Z',
      concurrentStreams: 4,
      email: 'user@example.com',
      emailVerified: true,
      profileName: 'Bobross',
      createdAt: '2023-06-15T12:00:00Z',
      subscriptionCountry: 'GB'
    })
    expect(info.perks).toEqual(['Ad-free', 'Offline viewing', 'Simulcasts', 'Game Vault'])
  })

  it('infers plan tier, streams, and perks cleanly from JWT benefits alone when subs endpoints are unavailable', () => {
    const info = buildMembershipInfo({
      jwtBenefits: ['catalog', 'concurrent_streams.1', 'cr_premium', 'no_ads', 'offline_viewing', 'simulcast']
    })
    expect(info.premium).toBe(true)
    expect(info.planName).toBe('Mega Fan')
    expect(info.concurrentStreams).toBe(1)
    expect(info.status).toBe('Active')
    expect(info.perks).toEqual(['Ad-free', 'Offline viewing', 'Simulcasts'])
  })

  it('handles Ultimate Fan annual trial and Free accounts', () => {
    const trial = buildMembershipInfo({
      jwtBenefits: ['cr_premium', 'concurrent_streams.6', 'no_ads', 'offline_viewing'],
      subsV3: {
        sku: 'ultimate_fan_annual',
        source: 'stripe',
        activeFreeTrial: true
      }
    })
    expect(trial.planName).toBe('Ultimate Fan')
    expect(trial.planType).toBe('Annual (Free Trial)')
    expect(trial.status).toBe('Free Trial')
    expect(trial.biller).toBe('Crunchyroll')
    expect(trial.concurrentStreams).toBe(6)

    const free = buildMembershipInfo({
      jwtBenefits: [],
      me: { email: 'free@example.com', email_verified: false }
    })
    expect(free.premium).toBe(false)
    expect(free.planName).toBe('Free')
    expect(free.status).toBe('Free')
    expect(free.perks).toEqual([])
  })

  it('prefers the selected multiprofile name and avatar over stale /me/profile primary fields', () => {
    const info = buildMembershipInfo({
      jwtBenefits: ['cr_premium'],
      profile: { profile_name: 'PrimaryUser', avatar: 'main.png' },
      selectedProfile: { profile_name: 'SecondProfile', avatar: 'sub.png', is_selected: true }
    })
    expect(info.profileName).toBe('SecondProfile')
    expect(info.avatar).toBe('sub.png')
  })
})
