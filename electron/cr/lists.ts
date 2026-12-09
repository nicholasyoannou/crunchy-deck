import { crFetch, CR } from './client.js'
import { accessToken, accountId } from './auth.js'

export interface CustomList {
  id: string
  title: string
  total: number
  hasItem: boolean
}

/** Lists the user's custom lists (Crunchylists) and whether `contentId` is already in each one. */
export async function loadCustomLists(contentId?: string, locale = 'en-US'): Promise<CustomList[]> {
  const token = await accessToken()
  const id = accountId()
  const res: any = await crFetch(`${CR.API}/content/v2/${id}/custom-lists?locale=${encodeURIComponent(locale)}`, {
    bearer: token
  })
  const lists: any[] = res?.data ?? []
  const out: CustomList[] = await Promise.all(
    lists.map(async (l: any) => {
      const listId = String(l.list_id ?? l.id ?? '')
      let hasItem = false
      if (contentId && listId) {
        try {
          const items: any = await crFetch(
            `${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}?n=100&locale=${encodeURIComponent(locale)}`,
            { bearer: token }
          )
          const rows: any[] = items?.data ?? []
          hasItem = rows.some((r) => String(r?.panel?.id ?? r?.id ?? '') === contentId)
        } catch {
          /* ignore check failure */
        }
      }
      return {
        id: listId,
        title: String(l.title ?? 'List'),
        total: Number(l.total ?? 0),
        hasItem
      }
    })
  )
  return out.filter((l) => !!l.id)
}

export async function addToCustomList(listId: string, contentId: string): Promise<boolean> {
  const token = await accessToken()
  const id = accountId()
  await crFetch(`${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}`, {
    bearer: token,
    json: { content_id: contentId }
  })
  return true
}

export async function removeFromCustomList(listId: string, contentId: string): Promise<boolean> {
  const token = await accessToken()
  const id = accountId()
  await crFetch(
    `${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}/${encodeURIComponent(contentId)}`,
    { bearer: token, method: 'DELETE' }
  )
  return false
}

export async function createCustomList(title: string, initialContentId?: string): Promise<CustomList> {
  const token = await accessToken()
  const id = accountId()
  const res: any = await crFetch(`${CR.API}/content/v2/${id}/custom-lists`, {
    bearer: token,
    json: { title: title.trim() }
  })
  const listId = String(res?.data?.[0]?.list_id ?? res?.list_id ?? '')
  let hasItem = false
  if (listId && initialContentId) {
    await addToCustomList(listId, initialContentId)
    hasItem = true
  }
  return { id: listId, title: title.trim(), total: hasItem ? 1 : 0, hasItem }
}

/** Loads the raw panel items inside a single Crunchylist, ready for `mapItems()`. */
export async function loadCustomListItems(listId: string, locale = 'en-US'): Promise<any[]> {
  const token = await accessToken()
  const id = accountId()
  const res: any = await crFetch(
    `${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}?n=100&locale=${encodeURIComponent(locale)}`,
    { bearer: token }
  )
  return res?.data ?? []
}

export async function deleteCustomList(listId: string): Promise<boolean> {
  const token = await accessToken()
  const id = accountId()
  await crFetch(`${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}`, {
    bearer: token,
    method: 'DELETE'
  })
  return true
}

export async function renameCustomList(listId: string, title: string): Promise<boolean> {
  const token = await accessToken()
  const id = accountId()
  await crFetch(`${CR.API}/content/v2/${id}/custom-lists/${encodeURIComponent(listId)}`, {
    bearer: token,
    method: 'PATCH',
    json: { title: title.trim() }
  })
  return true
}
