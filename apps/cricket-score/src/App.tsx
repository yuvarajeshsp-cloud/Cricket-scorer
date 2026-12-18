import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { House, ListOrdered, Radio, Target, Users } from "lucide-react"
import { toast } from "sonner"
import { BottomNav, Toaster } from "@rajesh-hub/ui"
import { useStore } from "@rajesh-hub/offline-store"
import type { InningsEvent, Match, MatchSetup, Player } from "./engine/types"
import { battingFirst, computeMatch, plural, replacePick, toScorecard, toSnapshot } from "./engine/score"
import { live, liveUrl, newSecret } from "./live"
import { newId, newPlayer, store, type AppData } from "./store"
import type { PickResult } from "./components/PlayerPicker"
import { Home } from "./screens/Home"
import { Setup } from "./screens/Setup"
import { Scoring } from "./screens/Scoring"
import { Scorecard } from "./screens/Scorecard"
import { Share } from "./screens/Share"
import { Overlay, Viewer } from "./screens/Viewer"
import { PlayerProfile, Players } from "./screens/Players"
import { AccountSheet } from "./components/AccountSheet"
import { canSignIn, useSession } from "./account"
import { providerName, useProfile } from "./profile"
import { CompleteProfile } from "./components/ProfileForm"
import { stamp, useSync } from "./sync"
import { addMissingGroupPlayers, asPlayer, groupPlayers, useMyGroups } from "./groups"
import { GroupPage, GroupsSection, JoinGroup } from "./screens/Groups"
import { postGroupEvent, useGroupAlerts } from "./alerts"
import { liveScoreText, whatsappUrl } from "./engine/share-text"
import { playerOfMatch } from "./engine/awards"

type Tab = "home" | "score" | "card" | "players" | "share"

function useHashRoute() {
  const [hash, setHash] = useState(() => location.hash)
  useEffect(() => {
    const on = () => setHash(location.hash)
    window.addEventListener("hashchange", on)
    return () => window.removeEventListener("hashchange", on)
  }, [])
  return hash
}

export default function App() {
  const hash = useHashRoute()
  const live = hash.match(/^#\/(live|overlay)\/([a-z0-9]+)/)
  // key: a different match code starts a fresh viewer, so the old score never shows.
  if (live) return live[1] === "live" ? <Viewer key={live[2]} matchId={live[2]} /> : <Overlay key={live[2]} matchId={live[2]} />
  const join = hash.match(/^#\/join\/([a-z0-9]+)/)
  if (join) return <JoinRoute code={join[1]} />
  const group = hash.match(/^#\/group\/([0-9a-f-]{36})/)
  return <ScorerApp groupRoute={group?.[1] ?? null} />
}

function JoinRoute({ code }: { code: string }) {
  const session = useSession()
  const prof = useProfile(session)
  if (session === undefined) return null
  return (
    <>
      <JoinGroup code={code} userId={session?.user.id ?? null} profile={prof.profile ?? null} onJoined={(id) => (location.hash = `#/group/${id}`)} />
      <CompleteProfile open={Boolean(session) && prof.profile === null} suggestedName={providerName(session)} email={session?.user.email} onSave={prof.save} />
      <Toaster position="top-center" />
    </>
  )
}

const showGroup = (id: string | null) => {
  location.hash = id ? `#/group/${id}` : ""
}

/** Save a picked player, put them in `team` for this match (moving them out of the other team), and add the event. */
function applyPick(d: AppData, r: PickResult, team: string | null, ev: InningsEvent | null): AppData {
  const players = r.isNew ? [...d.players, r.player] : d.players
  const matches = d.matches.map((m) => {
    if (m.id !== d.currentId) return m
    const roster = { ...m.roster, [r.player.id]: r.player.name }
    let squads = m.squads
    if (team) {
      squads = Object.fromEntries(
        Object.entries<string[]>({ [m.teamA]: [], [m.teamB]: [], ...m.squads }).map(([t, ids]) => [
          t,
          t === team ? (ids.includes(r.player.id) ? ids : [...ids, r.player.id]) : r.common ? ids : ids.filter((x) => x !== r.player.id),
        ]),
      )
    }
    let innings = m.innings
    if (ev) {
      innings = [...m.innings]
      const last = innings[innings.length - 1]
      innings[innings.length - 1] = { ...last, events: [...last.events, ev] }
    }
    return { ...m, roster, squads, innings }
  })
  return { ...d, players, matches }
}

function ScorerApp({ groupRoute }: { groupRoute: string | null }) {
  const { data, update: rawUpdate } = useStore(store)
  // Every change the scorer makes is stamped (updatedAt / tombstones) so it can sync.
  const update = useCallback((fn: (d: AppData) => AppData) => rawUpdate((prev) => stamp(prev, fn(prev))), [rawUpdate])
  const session = useSession()
  const sync = useSync(session?.user.id ?? null, data, rawUpdate)
  const [tab, setTab] = useState<Tab>("home")
  const [setupOpen, setSetupOpen] = useState(false)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [setupGroup, setSetupGroup] = useState<string | null>(null)
  const userId = session?.user.id ?? null
  const myGroups = useMyGroups(userId)
  const prof = useProfile(session)

  const match = data?.matches.find((m) => m.id === data.currentId) ?? null
  // In a group match, the group's players are offered too (not just players saved on this phone).
  const [groupRoster, setGroupRoster] = useState<Player[]>([])
  useEffect(() => {
    setGroupRoster([])
    if (!match?.groupId || !userId) return
    let alive = true
    groupPlayers(match.groupId).then((l) => alive && setGroupRoster(l.map(asPlayer)), () => undefined)
    return () => {
      alive = false
    }
  }, [match?.groupId, userId])
  const state = useMemo(() => (match ? computeMatch(match) : null), [match])
  const snapshot = useMemo(() => (match && state ? toSnapshot(match, state) : null), [match, state])

  // Group alerts: hear about other members' matches, and announce this phone's group matches.
  const groupNames = useMemo(() => Object.fromEntries((myGroups.groups ?? []).map((g) => [g.id, g.name])), [myGroups.groups])
  useGroupAlerts(userId, groupNames)
  const posted = useRef(new Set<string>())
  const started = Boolean(match?.innings.some((i) => i.events.some((e) => e.type === "ball")))
  const result = state?.result
  useEffect(() => {
    if (!userId || !match?.groupId || !started) return
    const key = `${match.id}:started`
    if (posted.current.has(key)) return
    posted.current.add(key)
    const title = `${match.teamA} vs ${match.teamB} has started`
    postGroupEvent(match.groupId, match.id, "started", title, `${plural(match.overs, "over")} · tap Watch to follow live`)
      .then((isNew) => {
        if (!isNew) return
        toast(`Everyone in ${groupNames[match.groupId!] ?? "the group"} has been told the match started.`, {
          duration: 8000,
          action: {
            label: "Tell on WhatsApp",
            onClick: () => {
              const st = computeMatch(match)
              window.open(whatsappUrl(liveScoreText(match, st, liveUrl(match.id))), "_blank")
            },
          },
        })
      })
      .catch(() => posted.current.delete(key))
  }, [userId, match?.id, match?.groupId, started])
  useEffect(() => {
    if (!userId || !match?.groupId || !result) return
    const key = `${match.id}:finished`
    if (posted.current.has(key)) return
    posted.current.add(key)
    const award = playerOfMatch(match)
    postGroupEvent(match.groupId, match.id, "finished", `${match.teamA} vs ${match.teamB}: ${result}`, award ? `Player of the match: ${award.name} (${award.line})` : undefined).catch(() =>
      posted.current.delete(key),
    )
  }, [userId, match?.id, match?.groupId, result])

  // Every change goes out to viewers.
  useEffect(() => {
    if (snapshot && match?.secret) live.publish(snapshot, match.secret)
  }, [snapshot])

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [tab, profileId, setupOpen])

  if (!data) return null

  const patch = (fn: (m: Match) => Match) =>
    update((d) => ({ ...d, matches: d.matches.map((m) => (m.id === d.currentId ? fn(m) : m)) }))

  const addEvent = (ev: InningsEvent) =>
    patch((m) => {
      if (computeMatch(m).current?.complete) return m
      const innings = [...m.innings]
      const last = innings[innings.length - 1]
      innings[innings.length - 1] = { ...last, events: [...last.events, ev] }
      return { ...m, innings }
    })

  const undo = () =>
    patch((m) => {
      const innings = [...m.innings]
      const last = innings[innings.length - 1]
      if (last.events.length === 0) {
        if (innings.length > 1) innings.pop()
        return { ...m, innings }
      }
      innings[innings.length - 1] = { ...last, events: last.events.slice(0, -1) }
      return { ...m, innings }
    })

  const startMatch = (s: MatchSetup, created: Player[], groupId: string | null = null, addToGroup: Player[] = []) => {
    // Leave the (scrolled) setup page at the top, so the scoring screen and its first
    // batter / bowler sheet open with nothing hidden under the iPhone status bar.
    window.scrollTo(0, 0)
    const [bat, bowl] = battingFirst(s)
    const all = [...data.players, ...created]
    const roster = Object.fromEntries(
      Object.values(s.squads)
        .flat()
        .map((id) => [id, all.find((p) => p.id === id)?.name ?? id]),
    )
    const m: Match = {
      ...s,
      id: newId(),
      secret: newSecret(),
      createdAt: new Date().toISOString(),
      roster,
      innings: [{ batting: bat, bowling: bowl, events: [] }],
      ...(groupId ? { groupId } : {}),
    }
    if (groupId && addToGroup.length)
      addMissingGroupPlayers(groupId, addToGroup).catch((e) => toast.error(`Couldn't add new players to the group: ${e instanceof Error ? e.message : e}`))
    update((d) => ({ ...d, players: [...d.players, ...created], matches: [...d.matches, m], currentId: m.id }))
    setSetupOpen(false)
    setTab("score")
  }

  const nextInnings = () =>
    patch((m) => {
      const first = m.innings[0]
      return { ...m, innings: [...m.innings, { batting: first.bowling, bowling: first.batting, events: [] }] }
    })

  const remove = (id: string) => {
    const gone = data.matches.find((m) => m.id === id)
    update((d) => ({ ...d, matches: d.matches.filter((m) => m.id !== id), currentId: d.currentId === id ? null : d.currentId }))
    if (gone)
      toast(gone.groupId ? "Deleted from this phone. It stays in the group's results." : "Match deleted", {
        action: { label: "Undo", onClick: () => update((d) => ({ ...d, matches: [...d.matches, gone] })) },
      })
  }

  const rename = (id: string, name: string) =>
    update((d) => ({
      ...d,
      players: d.players.map((p) => (p.id === id ? { ...p, name } : p)),
      matches: d.matches.map((m) => (m.roster[id] ? { ...m, roster: { ...m.roster, [id]: name } } : m)),
    }))

  const openMatch = (id: string) => {
    update((d) => ({ ...d, currentId: id }))
    setProfileId(null)
    setTab("score")
  }

  if (setupOpen) {
    return (
      <main className="mx-auto max-w-lg p-4">
        <Setup
          players={data.players}
          groups={myGroups.groups ?? []}
          initialGroupId={setupGroup}
          onCancel={() => setSetupOpen(false)}
          onStart={startMatch}
        />
      </main>
    )
  }

  const needsMatch = (tab === "score" || tab === "card" || tab === "share") && (!match || !state)
  const shown: Tab = needsMatch ? "home" : tab
  const profile = profileId ? data.players.find((p) => p.id === profileId) : undefined
  const openGroup = groupRoute && userId ? myGroups.groups?.find((g) => g.id === groupRoute) : undefined

  if (openGroup && userId) {
    return (
      <>
        <main className="mx-auto max-w-lg p-4">
          <GroupPage
            key={openGroup.id}
            group={openGroup}
            userId={userId}
            onBack={() => showGroup(null)}
            onChanged={() => void myGroups.reload()}
            onStartMatch={() => {
              setSetupGroup(openGroup.id)
              setSetupOpen(true)
              showGroup(null)
            }}
          />
        </main>
        <Toaster position="top-center" />
      </>
    )
  }

  return (
    <>
      <main className="mx-auto max-w-lg p-4">
        {profile ? (
          <PlayerProfile
            key={profile.id}
            player={profile}
            matches={data.matches}
            onBack={() => setProfileId(null)}
            onRename={(n) => rename(profile.id, n)}
            onOpenMatch={openMatch}
          />
        ) : (
          <>
            {shown === "home" && (
              <Home
                matches={data.matches}
                currentId={data.currentId}
                onNew={() => {
                  setSetupGroup(null)
                  setSetupOpen(true)
                }}
                onOpen={openMatch}
                onDelete={remove}
                groups={
                  canSignIn ? (
                    <GroupsSection
                      signedIn={Boolean(userId)}
                      groups={myGroups.groups}
                      onOpen={(id) => showGroup(id)}
                      onCreated={(g) => {
                        void myGroups.reload().then(() => showGroup(g.id))
                      }}
                    />
                  ) : null
                }
                account={
                  canSignIn ? (
                    <AccountSheet
                      session={session}
                      status={sync.status}
                      lastSynced={sync.lastSynced}
                      error={sync.error}
                      onSyncNow={sync.syncNow}
                      profile={prof.profile}
                      onSaveProfile={prof.save}
                    />
                  ) : null
                }
              />
            )}
            {shown === "score" && match && state && (
              <Scoring
                match={match}
                state={state}
                players={groupRoster.length ? [...data.players, ...groupRoster.filter((g) => !data.players.some((p) => p.id === g.id))] : data.players}
                liveLink={liveUrl(match.id)}
                onEvent={addEvent}
                onPlayer={(r, team, ev) => {
                  update((d) => applyPick(d, r, team, ev))
                  if (match.groupId && r.isNew && !r.player.guest)
                    addMissingGroupPlayers(match.groupId, [r.player]).catch(() => undefined)
                }}
                onReplace={(r, team, role, oldId) => {
                  update((d) => {
                    const picked = applyPick(d, r, team, null)
                    return {
                      ...picked,
                      matches: picked.matches.map((m) => {
                        if (m.id !== picked.currentId) return m
                        const innings = [...m.innings]
                        const last = innings[innings.length - 1]
                        innings[innings.length - 1] = { ...last, events: replacePick(last.events, role, oldId, r.player.id) }
                        return { ...m, innings }
                      }),
                    }
                  })
                  if (match.groupId && r.isNew && !r.player.guest)
                    addMissingGroupPlayers(match.groupId, [r.player]).catch(() => undefined)
                }}
                onUndo={undo}
                onNextInnings={nextInnings}
                onNewMatch={() => setSetupOpen(true)}
                onShare={() => setTab("share")}
              />
            )}
            {shown === "card" && match && state && <Scorecard card={toScorecard(match, state)} onOpenPlayer={setProfileId} />}
            {shown === "players" && (
              <Players
                players={data.players}
                matches={data.matches}
                onOpen={setProfileId}
                onAdd={(name) => {
                  const p = newPlayer(name)
                  update((d) => ({ ...d, players: [...d.players, p] }))
                  toast(`${p.name} added`)
                }}
              />
            )}
            {shown === "share" && match && state && <Share match={match} state={state} />}
          </>
        )}
      </main>
      <BottomNav
        items={[
          { key: "home", label: "Home", icon: House },
          { key: "score", label: "Score", icon: Target },
          { key: "card", label: "Scorecard", icon: ListOrdered },
          { key: "players", label: "Players", icon: Users },
          { key: "share", label: "Live", icon: Radio },
        ]}
        active={profile ? "players" : shown}
        onSelect={(k) => {
          if ((k === "score" || k === "card" || k === "share") && !match) {
            toast("Start or open a match first")
            return
          }
          setProfileId(null)
          setTab(k as Tab)
        }}
      />
      <CompleteProfile open={Boolean(session) && prof.profile === null} suggestedName={providerName(session)} email={session?.user.email} onSave={prof.save} />
      <Toaster position="top-center" />
    </>
  )
}
