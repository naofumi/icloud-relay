------------------------------- MODULE MailSlots -------------------------------
(***************************************************************************
 * Models withMailSlot in src/limits.ts:
 *   per-mailbox, per-IP, and process-total concurrency caps.
 * Acquire is one atomic check-then-increment (matches Node's sync preamble
 * before await). Release decrements in finally.
 ***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  MaxPerMailbox,    \* LIMITS.MAX_IN_FLIGHT_PER_MAILBOX
  MaxPerIp,         \* LIMITS.MAX_IN_FLIGHT_PER_IP
  MaxTotal          \* LIMITS.MAX_IN_FLIGHT_TOTAL

ASSUME MaxPerMailbox \in Nat /\ MaxPerMailbox > 0
ASSUME MaxPerIp \in Nat /\ MaxPerIp > 0
ASSUME MaxTotal \in Nat /\ MaxTotal > 0

\* Fixed small topology (cfg only overrides the numeric caps).
Clients == {"c1", "c2", "c3", "c4", "c5"}
MailboxOf == [
  c1 |-> "mA", c2 |-> "mA", c3 |-> "mA",
  c4 |-> "mB", c5 |-> "mB"
]
IpOf == [
  c1 |-> "ip1", c2 |-> "ip1", c3 |-> "ip2",
  c4 |-> "ip2", c5 |-> "ip3"
]

VARIABLES
  mailboxInFlight,  \* [mailbox -> Nat]
  ipInFlight,       \* [ip -> Nat]
  totalInFlight,    \* Nat
  pc                \* [client -> "idle" | "busy"]

Mailboxes == { MailboxOf[c] : c \in Clients }
Ips == { IpOf[c] : c \in Clients }

TypeOK ==
  /\ mailboxInFlight \in [Mailboxes -> Nat]
  /\ ipInFlight \in [Ips -> Nat]
  /\ totalInFlight \in Nat
  /\ pc \in [Clients -> {"idle", "busy"}]

Init ==
  /\ mailboxInFlight = [m \in Mailboxes |-> 0]
  /\ ipInFlight = [i \in Ips |-> 0]
  /\ totalInFlight = 0
  /\ pc = [c \in Clients |-> "idle"]

CanAcquire(c) ==
  /\ mailboxInFlight[MailboxOf[c]] < MaxPerMailbox
  /\ ipInFlight[IpOf[c]] < MaxPerIp
  /\ totalInFlight < MaxTotal

Acquire(c) ==
  /\ pc[c] = "idle"
  /\ CanAcquire(c)
  /\ mailboxInFlight' = [mailboxInFlight EXCEPT ![MailboxOf[c]] = @ + 1]
  /\ ipInFlight' = [ipInFlight EXCEPT ![IpOf[c]] = @ + 1]
  /\ totalInFlight' = totalInFlight + 1
  /\ pc' = [pc EXCEPT ![c] = "busy"]

Reject(c) ==
  /\ pc[c] = "idle"
  /\ ~CanAcquire(c)
  /\ UNCHANGED <<mailboxInFlight, ipInFlight, totalInFlight, pc>>

Release(c) ==
  /\ pc[c] = "busy"
  /\ mailboxInFlight' = [mailboxInFlight EXCEPT ![MailboxOf[c]] = @ - 1]
  /\ ipInFlight' = [ipInFlight EXCEPT ![IpOf[c]] = @ - 1]
  /\ totalInFlight' = totalInFlight - 1
  /\ pc' = [pc EXCEPT ![c] = "idle"]

Next == \E c \in Clients: Acquire(c) \/ Reject(c) \/ Release(c)

Spec == Init /\ [][Next]_<<mailboxInFlight, ipInFlight, totalInFlight, pc>>

InvMailbox == \A m \in Mailboxes: mailboxInFlight[m] <= MaxPerMailbox
InvIp == \A i \in Ips: ipInFlight[i] <= MaxPerIp
InvTotal == totalInFlight <= MaxTotal
InvNonNeg ==
  /\ totalInFlight >= 0
  /\ \A m \in Mailboxes: mailboxInFlight[m] >= 0
  /\ \A i \in Ips: ipInFlight[i] >= 0

InvBusyCount ==
  totalInFlight = Cardinality({ c \in Clients : pc[c] = "busy" })

=============================================================================
