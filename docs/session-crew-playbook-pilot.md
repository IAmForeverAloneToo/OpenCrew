# Community book swap pilot

This is a fictional notice, not an event announcement. Nothing was posted.

The pilot joins two independent contributions, an invitation and an FAQ, with
an independent review and a final edit. Before replaying the workflow, the
manager in the originating session removed the editor's reference to an
afternoon event, since it starts at 11:00, and made bringing books explicitly
optional. The [test corpus](../scripts/fixtures/playbook-book-swap.json)
preserves the two author submissions, the review and the manager-refined final
text, not the edit dialogue.

## Reproduce

Run `node scripts/verify-session-crew-playbook-graph.mjs --ordinary-pilot`.
It opens a private OpenCode 2.2.5 service. The scripted model transport
replays the independently authored inputs; the chat calls, playbook tool
execution, assignment receipts and restart are native. This is not a
provider-backed run inside the private service and does not test a Desktop
window or side panel. It needs no operator key and records no approval.

The manager saves and reads the exact team and workflow revisions, prepares
the graph, advances the two drafts, and reopens the same run after restarting
the service. Before the explicit review advance, the original attempts and
inbox records must be unchanged. The review receives both full drafts. The
editor receives the exact review, and the manager reads the final report by
its assignment ID. The script writes the final notice and a receipt to its
owned temporary qualification directory. It does not change the installed
plugin or skill.

The [manager skill companion](../skills/session-link-manager/PLAYBOOKS.md)
lists the exact stage commands. The portable skill does not assume
these tools exist.

## Final notice

```markdown
# Community Book Swap

Come along to browse the books and find your next read. Bring books to swap if you like, or just drop in.

- **Where:** Maple Room, Northbridge Community Centre
- **When:** Saturday, 13 March 2027, from 11:00 to 13:00 local time
- **Cost:** Free, no registration needed

## FAQ

**Do I need to register or pay anything?**
No. The event is free and there is no registration.

**How many books can I bring?**
Up to five books. Please bring them in good condition.

**How many books can I take?**
Up to two. Everyone is welcome to take books, even if they did not bring any.

**Can children attend?**
Yes, children are welcome when accompanied by an adult.

We hope to see you there.
```
