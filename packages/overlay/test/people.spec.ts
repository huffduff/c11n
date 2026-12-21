// @vitest-environment happy-dom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, Member, Person, PeopleHandlers, Role } from '../src/lib/api'
import { canRevoke, invitableRoles } from '../src/lib/permissions'
import { usePeopleStore, STACK_LIMIT } from '../src/stores/people'
import { useSessionStore } from '../src/stores/session'
import PeopleDialog from '../src/components/PeopleDialog.vue'
import NameDialog from '../src/components/NameDialog.vue'
import Toolbar from '../src/components/Toolbar.vue'

function makeMockBackend(overrides: Partial<C11nBackend> = {}): C11nBackend {
  return {
    invite: vi.fn(),
    updateMyName: vi.fn(),
    renew: vi.fn().mockResolvedValue(undefined),
    listMembers: vi.fn().mockResolvedValue([]),
    revokeMember: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    me: vi.fn().mockReturnValue(null),
    listComments: vi.fn().mockResolvedValue([]),
    createComment: vi.fn(),
    setResolved: vi.fn().mockResolvedValue(undefined),
    deleteComment: vi.fn().mockResolvedValue(undefined),
    editComment: vi.fn(),
    editReply: vi.fn(),
    deleteReply: vi.fn().mockResolvedValue(undefined),
    listReplies: vi.fn().mockResolvedValue([]),
    createReply: vi.fn(),
    subscribe: vi.fn().mockReturnValue(() => {}),
    subscribePeople: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  }
}

const members: Member[] = [
  { id: 'u1', email: 'me@example.com', name: 'Me', role: 'owner', disabled: false },
  { id: 'u2', email: 'team@example.com', name: 'Team', role: 'team', disabled: false },
  { id: 'u3', email: 'client@example.com', name: 'Client', role: 'client', disabled: false },
  { id: 'u4', email: 'boss@example.com', name: 'Boss', role: 'owner', disabled: false },
  { id: 'u5', email: 'gone@example.com', name: 'Gone', role: 'client', disabled: true },
]

function signInAs(role: Role, id = 'u1') {
  useSessionStore().me = { id, email: `${role}@example.com`, name: `My ${role}`, nameConfirmed: true, role }
}

describe('people permissions (ADR 0008)', () => {

  it('team invites clients only; the owner team/client/owner; nobody an agent', () => {
    expect(invitableRoles('team')).toEqual(['client'])
    expect(invitableRoles('owner')).toEqual(['team', 'client', 'owner'])
    expect(invitableRoles('client')).toEqual([])
    expect(invitableRoles('agent')).toEqual([])
  })

  it('revoke: owner any non-owner, team clients, nobody themselves or a revoked account', () => {
    const owner = { id: 'u1', role: 'owner' as Role }
    const team = { id: 'u2', role: 'team' as Role }
    const revocable = (me: { id: string; role: Role }) =>
      members.filter((m) => canRevoke(me, m)).map((m) => m.email)
    expect(revocable(owner)).toEqual(['team@example.com', 'client@example.com'])
    expect(revocable(team)).toEqual(['client@example.com'])
    expect(revocable({ id: 'u3', role: 'client' })).toEqual([])
    expect(canRevoke(null, members[2])).toBe(false)
  })
})

describe('people store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  function wire(role: Role, id = 'u1') {
    let handlers: PeopleHandlers = {}
    const unsubscribe = vi.fn()
    const subscribePeople = vi.fn((h: PeopleHandlers) => {
      handlers = h
      return unsubscribe
    })
    setBackend(makeMockBackend({ subscribePeople }))
    signInAs(role, id)
    const people = usePeopleStore()
    people.start()
    return { people, subscribePeople, unsubscribe, handlers: () => handlers }
  }


  it('start is idempotent and stop tears down', () => {
    const { people, subscribePeople, unsubscribe } = wire('client')
    people.start()
    expect(subscribePeople).toHaveBeenCalledTimes(1)
    people.stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(people.online).toEqual([])
  })

  it('the stack is everyone online but me, capped with an overflow count', () => {
    const { people, handlers } = wire('client')
    const users: Person[] = [
      { id: 'u1', name: 'My client', role: 'client' },
      ...Array.from({ length: STACK_LIMIT + 2 }, (_, i) => ({ id: `o${i}`, name: `Other ${i}`, role: 'team' as Role })),
    ]
    handlers().onPresence!({ version: 1, users })
    expect(people.others.map((u) => u.id)).not.toContain('u1')
    expect(people.stack).toHaveLength(STACK_LIMIT)
    expect(people.overflow).toBe(2)
  })

  it('a pushed member upserts into the roster', () => {
    const { people, handlers } = wire('owner')
    people.members = [members[2]]
    handlers().onMember!({ ...members[2], disabled: true })
    handlers().onMember!(members[1])
    expect(people.members.map((m) => [m.id, m.disabled])).toEqual([
      ['u3', true],
      ['u2', false],
    ])
  })

  it('the roster is every member, flagged online, plus anyone online not yet listed', () => {
    const { people, handlers } = wire('client', 'u3')
    people.members = [...members]
    handlers().onPresence!({
      version: 1,
      users: [
        { id: 'u3', name: 'Client', role: 'client' },
        { id: 'u9', name: 'New', role: 'team' },
      ],
    })
    expect(people.roster.map((m) => [m.id, m.online])).toEqual([
      ['u1', false],
      ['u2', false],
      ['u3', true],
      ['u4', false],
      ['u5', false],
      ['u9', true],
    ])
    expect(people.roster.find((m) => m.id === 'u9')).toMatchObject({ email: '', disabled: false })
  })

  it('invite sends the optional name, and none when it is blank', async () => {
    const invite = vi.fn().mockResolvedValue({ link: 'http://x/__c11n/auth/#t=a', expiresAt: '' })
    setBackend(makeMockBackend({ invite }))
    signInAs('owner')
    const people = usePeopleStore()

    await people.invite('ann@example.com', 'team', '  Ann Lee ')
    expect(invite).toHaveBeenLastCalledWith('ann@example.com', 'team', 'Ann Lee')

    await people.invite('ann@example.com', 'team', '   ')
    expect(invite.mock.calls[1]).toEqual(['ann@example.com', 'team'])
  })

  it('revoke marks the row revoked without refetching', async () => {
    const listMembers = vi.fn().mockResolvedValue(members)
    const revokeMember = vi.fn().mockResolvedValue(undefined)
    setBackend(makeMockBackend({ listMembers, revokeMember }))
    signInAs('owner')
    const people = usePeopleStore()
    await people.loadMembers()

    await people.revoke(members[2])
    expect(revokeMember).not.toHaveBeenCalled() // first call only arms
    await people.revoke(members[2])
    expect(revokeMember).toHaveBeenCalledWith('u3')
    expect(listMembers).toHaveBeenCalledTimes(1)
    expect(people.members.find((m) => m.id === 'u3')!.disabled).toBe(true)
  })
})

describe('PeopleDialog.vue', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    setActivePinia((pinia = createPinia()))
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.unstubAllGlobals()
  })

  async function mountAs(role: Role, overrides: Partial<C11nBackend> = {}, id = 'u1') {
    const mock = makeMockBackend({ listMembers: vi.fn().mockResolvedValue(members), ...overrides })
    setBackend(mock)
    signInAs(role, id)
    const people = usePeopleStore()
    people.online = [
      { id, name: `My ${role}`, role },
      { id: 'u4', name: 'Boss', role: 'owner' },
    ]
    people.openDialog()
    wrapper = mount(PeopleDialog, { global: { plugins: [pinia] } })
    await nextTick()
    return { mock, wrapper, people }
  }

  function optionTexts(w: VueWrapper): string[] {
    return w.findAll('.c11n-invite-role option').map((o) => o.text())
  }

  function revocable(w: VueWrapper): string[] {
    return w
      .findAll('.c11n-member')
      .filter((row) => row.find('.c11n-member-revoke').exists())
      .map((row) => row.attributes('data-member-email') ?? '')
  }

  it('every role sees every member once, emails included, online ones badged; me, owners, online, active, revoked', async () => {
    for (const role of ['client', 'agent'] as Role[]) {
      setActivePinia((pinia = createPinia()))
      const { mock, wrapper: w } = await mountAs(role, {}, 'u3')
      expect(mock.listMembers).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(w.findAll('.c11n-member')).toHaveLength(5))
      const rows = w.findAll('.c11n-member')
      expect(rows.map((r) => r.attributes('data-user-id'))).toEqual(['u3', 'u1', 'u4', 'u2', 'u5'])
      expect(rows.map((r) => r.find('.c11n-member-email').text())).toEqual([
        'client@example.com',
        'me@example.com',
        'boss@example.com',
        'team@example.com',
        'gone@example.com',
      ])
      const badged = rows.filter((r) => r.find('.c11n-avatar-online').exists())
      expect(badged.map((r) => r.attributes('data-user-id'))).toEqual(['u3', 'u4'])
      expect(w.find('[data-user-id="u3"] .c11n-member-you').exists()).toBe(true)
      w.unmount()
      wrapper = null
    }
  })

  it('a client or agent sees no Invite form and no Revoke', async () => {
    for (const role of ['client', 'agent'] as Role[]) {
      setActivePinia((pinia = createPinia()))
      const { wrapper: w } = await mountAs(role, {}, 'u3')
      await vi.waitFor(() => expect(w.findAll('.c11n-member')).toHaveLength(5))
      expect(w.find('.c11n-invite').exists()).toBe(false)
      expect(revocable(w)).toEqual([])
      w.unmount()
      wrapper = null
    }
  })

  it('team may invite clients only; the owner team/client/owner', async () => {
    const team = await mountAs('team', {}, 'u2')
    expect(optionTexts(team.wrapper)).toEqual(['client'])
    team.wrapper.unmount()

    setActivePinia((pinia = createPinia()))
    const owner = await mountAs('owner')
    expect(optionTexts(owner.wrapper)).toEqual(['team', 'client', 'owner'])
  })


  it('creating an invite shows the returned link; Copy copies it', async () => {
    const link = 'http://127.0.0.1:18080/__c11n/auth/#t=abc'
    const { mock, wrapper } = await mountAs('team', {
      invite: vi.fn().mockResolvedValue({ link, expiresAt: '2026-11-28T00:00:00.000Z' }),
    }, 'u2')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    await wrapper.find('.c11n-invite-email').setValue('client@example.com')
    await wrapper.find('.c11n-invite-form').trigger('submit')

    await vi.waitFor(() => expect(wrapper.find('.c11n-invite-link').exists()).toBe(true))
    expect(mock.invite).toHaveBeenCalledWith('client@example.com', 'client')
    expect((wrapper.find('.c11n-invite-link').element as HTMLInputElement).value).toBe(link)

    const copy = () => wrapper.find('.c11n-invite-copy')
    expect(copy().find('.lucide-clipboard-copy').exists()).toBe(true)
    await copy().trigger('click')
    expect(writeText).toHaveBeenCalledWith(link)
    await vi.waitFor(() => expect(copy().find('.lucide-clipboard-check').exists()).toBe(true))
    expect(copy().find('.lucide-clipboard-copy').exists()).toBe(false)
  })

  it('shows the server message when the invite is refused', async () => {
    const err = Object.assign(new Error('team members can only invite clients'), { status: 403 })
    const { wrapper } = await mountAs('team', { invite: vi.fn().mockRejectedValue(err) }, 'u2')

    await wrapper.find('.c11n-invite-email').setValue('boss@example.com')
    await wrapper.find('.c11n-invite-form').trigger('submit')

    await vi.waitFor(() => expect(wrapper.find('.c11n-invite-error').exists()).toBe(true))
    expect(wrapper.find('.c11n-invite-error').text()).toContain('cannot invite that user')
    expect(wrapper.find('.c11n-invite-link').exists()).toBe(false)
  })

  it('offers Revoke exactly where ADR 0008 allows it, and lists revoked rows', async () => {
    const { wrapper } = await mountAs('owner')
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))
    expect(revocable(wrapper)).toEqual(['team@example.com', 'client@example.com'])
    expect(wrapper.find('[data-member-email="gone@example.com"] .c11n-member-disabled-tag').text()).toBe(
      'revoked',
    )
  })

  it('revokes only after the second click', async () => {
    const revokeMember = vi.fn().mockResolvedValue(undefined)
    const { wrapper } = await mountAs('owner', { revokeMember })
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    const row = () => wrapper.find('[data-member-email="client@example.com"]')
    await row().find('.c11n-member-revoke').trigger('click')
    expect(revokeMember).not.toHaveBeenCalled()
    await row().find('.c11n-member-revoke-confirm').trigger('click')
    await vi.waitFor(() => expect(row().find('.c11n-member-disabled-tag').exists()).toBe(true))
    expect(revokeMember).toHaveBeenCalledWith('u3')
  })

  it('shows a clear message when the server refuses the revoke', async () => {
    const revokeMember = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('team members can only revoke clients'), { status: 403 }))
    const { wrapper } = await mountAs('team', { revokeMember }, 'u2')
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    const row = wrapper.find('[data-member-email="client@example.com"]')
    await row.find('.c11n-member-revoke').trigger('click')
    await row.find('.c11n-member-revoke-confirm').trigger('click')
    await vi.waitFor(() => expect(wrapper.find('.c11n-members-error').exists()).toBe(true))
    expect(wrapper.find('.c11n-members-error').text()).toContain('cannot revoke that member')
  })

  it('Esc (the dialog cancel event) and the close button close it', async () => {
    const { wrapper, people } = await mountAs('client')
    await wrapper.find('dialog').trigger('cancel')
    expect(people.dialogOpen).toBe(false)

    people.openDialog()
    await wrapper.find('.c11n-people-close').trigger('click')
    expect(people.dialogOpen).toBe(false)
  })
})

describe('NameDialog.vue', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    setActivePinia((pinia = createPinia()))
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  function mountFor(nameConfirmed: boolean, overrides: Partial<C11nBackend> = {}) {
    const updateMyName = vi.fn(async (name: string) => name.trim().replace(/\s+/g, ' '))
    const mock = makeMockBackend({ updateMyName, ...overrides })
    setBackend(mock)
    const session = useSessionStore()
    session.me = { id: 'u1', email: 'jane.doe@example.com', name: 'Jane Doe', nameConfirmed, role: 'client' }
    wrapper = mount(NameDialog, { global: { plugins: [pinia] } })
    return { session, mock, wrapper }
  }

  it('opens on first sign-in, prefilled, with no way to skip it', () => {
    const { session, wrapper } = mountFor(false)
    expect(session.nameDialogOpen).toBe(true)
    expect((wrapper.find('.c11n-name-input').element as HTMLInputElement).value).toBe('Jane Doe')
    expect(wrapper.find('.c11n-name-cancel').exists()).toBe(false)
    // Esc does not dismiss it either.
    wrapper.find('dialog').trigger('cancel')
    expect(session.nameDialogOpen).toBe(true)
  })

  it('keeping the suggested name confirms it', async () => {
    const { session, mock, wrapper } = mountFor(false)
    await wrapper.find('.c11n-name-body').trigger('submit')
    await vi.waitFor(() => expect(mock.updateMyName).toHaveBeenCalledWith('Jane Doe'))
    await vi.waitFor(() => expect(session.nameDialogOpen).toBe(false))
    expect(session.me).toMatchObject({ name: 'Jane Doe', nameConfirmed: true })
  })

  it('saves a changed name, whitespace folded', async () => {
    const { session, mock, wrapper } = mountFor(false)
    await wrapper.find('.c11n-name-input').setValue('  Jane   D. ')
    await wrapper.find('.c11n-name-body').trigger('submit')
    await vi.waitFor(() => expect(mock.updateMyName).toHaveBeenCalledWith('Jane D.'))
    await vi.waitFor(() => expect(session.me!.name).toBe('Jane D.'))
  })

  it('a blank name cannot be submitted', async () => {
    const { mock, wrapper } = mountFor(false)
    await wrapper.find('.c11n-name-input').setValue('   ')
    expect(wrapper.find('.c11n-name-save').attributes('disabled')).toBeDefined()
    await wrapper.find('.c11n-name-body').trigger('submit')
    expect(mock.updateMyName).not.toHaveBeenCalled()
  })

  it('stays open with the server message when the save fails', async () => {
    const { session, wrapper } = mountFor(false, {
      updateMyName: vi.fn().mockRejectedValue(new Error('name must be at most 80 characters')),
    })
    await wrapper.find('.c11n-name-body').trigger('submit')
    await vi.waitFor(() => expect(wrapper.find('[role="alert"]').exists()).toBe(true))
    expect(wrapper.find('[role="alert"]').text()).toContain('80 characters')
    expect(session.nameDialogOpen).toBe(true)
  })

  it('once confirmed, it only opens from Edit name and can be cancelled', async () => {
    const { session, mock } = mountFor(true)
    expect(session.nameDialogOpen).toBe(false)

    session.editName()
    expect(session.nameDialogOpen).toBe(true)
    wrapper!.unmount()
    wrapper = mount(NameDialog, { global: { plugins: [pinia] } })
    await wrapper.find('.c11n-name-cancel').trigger('click')
    expect(session.nameDialogOpen).toBe(false)
    expect(mock.updateMyName).not.toHaveBeenCalled()
  })
})

describe('Toolbar.vue people and self menu', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    setActivePinia((pinia = createPinia()))
    setBackend(makeMockBackend())
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  function mountToolbar() {
    wrapper = mount(Toolbar, { global: { plugins: [pinia] }, attachTo: document.body })
    return wrapper
  }

  it('shows my avatar, not my name, and the others as an overlapping stack', async () => {
    signInAs('team')
    const people = usePeopleStore()
    people.online = [
      { id: 'u1', name: 'My team', role: 'team' },
      { id: 'a', name: 'Ana Lima', role: 'client' },
      { id: 'b', name: 'Bot', role: 'agent' },
    ]
    const w = mountToolbar()
    await nextTick()

    expect(w.find('.c11n-self-toggle').attributes('aria-label')).toBe('Account: My team')
    expect(w.find('.c11n-self-toggle .c11n-avatar').text()).toBe('MT')
    const stack = w.findAll('.c11n-stack-avatar')
    expect(stack.map((a) => a.attributes('aria-label'))).toEqual(['Ana Lima', 'Bot'])
    expect(stack[0].text()).toBe('AL')
    expect(stack[1].find('.c11n-avatar-bot').exists()).toBe(true)
    expect(w.find('.c11n-people-toggle').attributes('aria-label')).toBe('People (2 others online)')
  })

  it('shows +N past the stack limit', async () => {
    signInAs('client')
    usePeopleStore().online = Array.from({ length: STACK_LIMIT + 3 }, (_, i) => ({
      id: `o${i}`,
      name: `Other ${i}`,
      role: 'client' as Role,
    }))
    const w = mountToolbar()
    await nextTick()
    expect(w.findAll('.c11n-stack-avatar')).toHaveLength(STACK_LIMIT)
    expect(w.find('.c11n-stack-more').text()).toBe('+3')
  })

  it('the stack opens the People dialog', async () => {
    signInAs('client')
    const w = mountToolbar()
    await w.find('.c11n-people-toggle').trigger('click')
    expect(usePeopleStore().dialogOpen).toBe(true)
  })

  // The menu is a native popover: the browser opens and closes it, and the
  // test DOM implements neither, so these pin the wiring that drives it.
  it('Edit name in my menu opens the name dialog and closes the menu', async () => {
    signInAs('client')
    const w = mountToolbar()
    const item = w.find('#c11n-self-menu .c11n-self-edit-name')
    expect(item.attributes('popovertarget')).toBe('c11n-self-menu')
    expect(item.attributes('popovertargetaction')).toBe('hide')
    await item.trigger('click')
    expect(useSessionStore().nameDialogOpen).toBe(true)
  })

  it('my avatar opens a menu with name, email and Sign out', async () => {
    signInAs('client')
    const session = useSessionStore()
    const logout = vi.spyOn(session, 'logout').mockResolvedValue(undefined)
    const w = mountToolbar()

    const toggle = w.find('.c11n-self-toggle')
    expect(toggle.attributes('popovertarget')).toBe('c11n-self-menu')
    const menu = w.find('#c11n-self-menu')
    expect(menu.attributes('popover')).toBe('auto')
    expect(menu.attributes('role')).toBe('menu')
    expect(menu.text()).toContain('My client')
    expect(menu.text()).toContain('client@example.com')
    await menu.find('.c11n-signout').trigger('click')
    expect(logout).toHaveBeenCalled()
  })
})
