import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import {
  type R22RebacCreateInput,
  type RebacObjectType,
  RebacObjectTypeSchema,
  type RebacRelation,
  type RebacTuple,
} from "./r22_authzed_rebac_tenant_isolation_schema";

export interface RebacOutboxReplayEntry {
  eventId: string;
  tenantId: string;
  zedToken: string;
  operation: "check_permission";
  allowed: boolean;
  crossTenantViolationCount: number;
  recordedAt: string;
}

export interface R22RebacEvaluationResult {
  allowed: boolean;
  status: "allowed" | "denied";
  matchedRelations: RebacRelation[];
  effectiveTupleCount: number;
  ignoredCrossTenantTuples: RebacTuple[];
  crossTenantViolations: RebacTuple[];
  crossTenantViolationDetected: boolean;
  hopCount: number;
  cycleDetected: boolean;
  resolutionPath: string[];
  zedToken: string;
  outboxReplayEntry: RebacOutboxReplayEntry;
}

export interface R22RebacLookupResult {
  objectIds: string[];
  crossTenantViolations: RebacTuple[];
  cycleDetected: boolean;
}

export interface R22RebacAdapter {
  evaluate(params: {
    callerTenantId: string;
    input: R22RebacCreateInput;
  }): R22RebacEvaluationResult;
  lookupResources?(params: {
    callerTenantId: string;
    subject: string;
    relation: RebacRelation;
    objectType: RebacObjectType;
    tuples: readonly RebacTuple[];
  }): R22RebacLookupResult;
}

const IMPLIED_RELATIONS: Readonly<
  Record<RebacRelation, readonly RebacRelation[]>
> = {
  owner: ["owner", "editor", "viewer"],
  editor: ["editor", "viewer"],
  viewer: ["viewer"],
  billing_admin: ["billing_admin"],
  member: ["member"],
  parent: ["parent"],
};

function compareTuples(a: RebacTuple, b: RebacTuple): number {
  return (
    a.objectTenantId.localeCompare(b.objectTenantId) ||
    a.objectType.localeCompare(b.objectType) ||
    a.objectId.localeCompare(b.objectId) ||
    a.relation.localeCompare(b.relation) ||
    a.subject.localeCompare(b.subject)
  );
}

function objectKey(objectType: RebacObjectType, objectId: string): string {
  return `${objectType}:${objectId}`;
}

function normalizePrincipal(subject: string): string {
  const hashIdx = subject.indexOf("#");
  if (hashIdx === -1) return subject;
  return subject.slice(0, hashIdx);
}

function parseObjectRef(
  ref: string,
): { objectType: RebacObjectType; objectId: string } | null {
  const base = normalizePrincipal(ref);
  const colonIdx = base.indexOf(":");
  if (colonIdx <= 0 || colonIdx === base.length - 1) return null;
  const rawType = base.slice(0, colonIdx);
  const objectId = base.slice(colonIdx + 1);
  const parsedType = RebacObjectTypeSchema.safeParse(rawType);
  if (!parsedType.success || objectId.length === 0) return null;
  return { objectType: parsedType.data, objectId };
}

function partitionTuplesByTenant(
  callerTenantId: string,
  tuples: readonly RebacTuple[],
): {
  sameTenantTuples: RebacTuple[];
  crossTenantViolations: RebacTuple[];
} {
  const sameTenantTuples: RebacTuple[] = [];
  const crossTenantViolations: RebacTuple[] = [];
  for (const tuple of tuples) {
    if (tuple.objectTenantId !== callerTenantId) {
      crossTenantViolations.push(tuple);
    } else {
      sameTenantTuples.push(tuple);
    }
  }
  return { sameTenantTuples, crossTenantViolations };
}

interface PrincipalTraversal {
  hops: Map<string, number>;
  paths: Map<string, string[]>;
  cycleDetected: boolean;
}

/**
 * Cycle-safe BFS expanding group memberships:
 * user:alice --(member)--> group:eng --(member)--> group:org
 */
function expandPrincipals(
  startSubject: string,
  sameTenantTuples: readonly RebacTuple[],
): PrincipalTraversal {
  const hops = new Map<string, number>();
  const paths = new Map<string, string[]>();
  const startBase = normalizePrincipal(startSubject);

  hops.set(startSubject, 0);
  paths.set(startSubject, [startSubject]);
  if (startBase !== startSubject) {
    hops.set(startBase, 0);
    paths.set(startBase, [startBase]);
  }

  const queue: string[] = [startSubject];
  if (startBase !== startSubject) {
    queue.push(startBase);
  }

  let cycleDetected = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentHops = hops.get(current) ?? 0;
    const currentPath = paths.get(current) ?? [current];

    for (const tuple of sameTenantTuples) {
      if (tuple.relation !== "member" || tuple.objectType !== "group") {
        continue;
      }
      if (
        tuple.subject !== current &&
        normalizePrincipal(tuple.subject) !== current
      ) {
        continue;
      }

      const groupPrincipal = objectKey("group", tuple.objectId);
      if (hops.has(groupPrincipal)) {
        if (
          currentPath.includes(groupPrincipal) ||
          currentPath.includes(`${groupPrincipal}#member`)
        ) {
          cycleDetected = true;
        }
        continue;
      }

      hops.set(groupPrincipal, currentHops + 1);
      paths.set(groupPrincipal, [...currentPath, `${groupPrincipal}#member`]);
      queue.push(groupPrincipal);
    }
  }

  return { hops, paths, cycleDetected };
}

interface AncestorTraversal {
  hops: Map<string, number>;
  paths: Map<string, string[]>;
  cycleDetected: boolean;
}

/**
 * Cycle-safe BFS expanding parent hierarchy upward:
 * workspace:ws1 --(parent)--> project:p1 --(parent)--> deployment:d1
 */
function expandAncestorObjects(
  startObjectType: RebacObjectType,
  startObjectId: string,
  sameTenantTuples: readonly RebacTuple[],
): AncestorTraversal {
  const startKey = objectKey(startObjectType, startObjectId);
  const hops = new Map<string, number>([[startKey, 0]]);
  const paths = new Map<string, string[]>([[startKey, [startKey]]]);
  const queue: Array<{ objectType: RebacObjectType; objectId: string }> = [
    { objectType: startObjectType, objectId: startObjectId },
  ];

  let cycleDetected = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currKey = objectKey(current.objectType, current.objectId);
    const currentHops = hops.get(currKey) ?? 0;
    const currentPath = paths.get(currKey) ?? [currKey];

    for (const tuple of sameTenantTuples) {
      if (
        tuple.relation !== "parent" ||
        tuple.objectType !== current.objectType ||
        tuple.objectId !== current.objectId
      ) {
        continue;
      }

      const parentRef = parseObjectRef(tuple.subject);
      if (!parentRef) continue;

      const parentKey = objectKey(parentRef.objectType, parentRef.objectId);
      if (hops.has(parentKey)) {
        if (currentPath.includes(parentKey)) {
          cycleDetected = true;
        }
        continue;
      }

      hops.set(parentKey, currentHops + 1);
      paths.set(parentKey, [...currentPath, `${parentKey}#parent`]);
      queue.push(parentRef);
    }
  }

  return { hops, paths, cycleDetected };
}

/**
 * Cycle-safe forward BFS resource lookup within a single tenant.
 */
export function evaluateLookupResources(params: {
  callerTenantId: string;
  subject: string;
  relation: RebacRelation;
  objectType: RebacObjectType;
  tuples: readonly RebacTuple[];
}): R22RebacLookupResult {
  const { sameTenantTuples, crossTenantViolations } = partitionTuplesByTenant(
    params.callerTenantId,
    params.tuples,
  );

  const principalTraversal = expandPrincipals(params.subject, sameTenantTuples);
  let cycleDetected = principalTraversal.cycleDetected;

  const authorizedObjects = new Set<string>();
  const queue: string[] = [];

  for (const tuple of sameTenantTuples) {
    if (!IMPLIED_RELATIONS[tuple.relation].includes(params.relation)) {
      continue;
    }
    const matchesPrincipal =
      principalTraversal.hops.has(tuple.subject) ||
      principalTraversal.hops.has(normalizePrincipal(tuple.subject));
    if (!matchesPrincipal) continue;

    const key = objectKey(tuple.objectType, tuple.objectId);
    if (!authorizedObjects.has(key)) {
      authorizedObjects.add(key);
      queue.push(key);
    }
  }

  // Propagate authorization downward through parent edges (parent -> child)
  const parentChildrenMap = new Map<string, string[]>();
  for (const tuple of sameTenantTuples) {
    if (tuple.relation !== "parent") continue;
    const parentRef = parseObjectRef(tuple.subject);
    if (!parentRef) continue;
    const pKey = objectKey(parentRef.objectType, parentRef.objectId);
    const cKey = objectKey(tuple.objectType, tuple.objectId);
    const existing = parentChildrenMap.get(pKey);
    if (existing) {
      existing.push(cKey);
    } else {
      parentChildrenMap.set(pKey, [cKey]);
    }
  }

  const visitedDownward = new Set<string>(authorizedObjects);
  while (queue.length > 0) {
    const parentKey = queue.shift()!;
    const children = parentChildrenMap.get(parentKey);
    if (!children) continue;
    for (const childKey of children) {
      if (visitedDownward.has(childKey)) {
        cycleDetected = true;
        continue;
      }
      visitedDownward.add(childKey);
      authorizedObjects.add(childKey);
      queue.push(childKey);
    }
  }

  const prefix = `${params.objectType}:`;
  const objectIds = Array.from(authorizedObjects)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    .sort();

  return {
    objectIds,
    crossTenantViolations,
    cycleDetected,
  };
}

export class DefaultR22RebacAdapter implements R22RebacAdapter {
  evaluate(params: {
    callerTenantId: string;
    input: R22RebacCreateInput;
  }): R22RebacEvaluationResult {
    const { callerTenantId, input } = params;

    if (input.simulateDegraded === true) {
      throw new Error("OWN19_REBAC_UNAVAILABLE");
    }

    const { sameTenantTuples, crossTenantViolations } = partitionTuplesByTenant(
      callerTenantId,
      input.tuples,
    );

    const principalTraversal = expandPrincipals(
      input.checkSubject,
      sameTenantTuples,
    );
    const ancestorTraversal = expandAncestorObjects(
      input.checkObjectType,
      input.checkObjectId,
      sameTenantTuples,
    );

    const matchedRelationSet = new Set<RebacRelation>();
    let bestHopCount = Number.POSITIVE_INFINITY;
    let bestResolutionPath: string[] = [];

    for (const tuple of sameTenantTuples) {
      if (!IMPLIED_RELATIONS[tuple.relation].includes(input.checkRelation)) {
        continue;
      }

      const subjectKey = principalTraversal.hops.has(tuple.subject)
        ? tuple.subject
        : principalTraversal.hops.has(normalizePrincipal(tuple.subject))
          ? normalizePrincipal(tuple.subject)
          : null;
      if (subjectKey === null) continue;

      const tupleObjKey = objectKey(tuple.objectType, tuple.objectId);
      const objHops = ancestorTraversal.hops.get(tupleObjKey);
      if (objHops === undefined) continue;

      matchedRelationSet.add(tuple.relation);

      const subjHops = principalTraversal.hops.get(subjectKey) ?? 0;
      const totalHops = subjHops + objHops;
      if (totalHops < bestHopCount) {
        bestHopCount = totalHops;
        const subjPath = principalTraversal.paths.get(subjectKey) ?? [
          subjectKey,
        ];
        const objPath = ancestorTraversal.paths.get(tupleObjKey) ?? [
          tupleObjKey,
        ];
        bestResolutionPath = [
          ...subjPath,
          `${tupleObjKey}#${tuple.relation}`,
          ...objPath.slice(0, -1).reverse(),
        ];
      }
    }

    const matchedRelations = Array.from(matchedRelationSet).sort();
    const allowed = matchedRelations.length > 0;
    const status: "allowed" | "denied" = allowed ? "allowed" : "denied";
    const hopCount = allowed ? bestHopCount : 0;
    const cycleDetected =
      principalTraversal.cycleDetected || ancestorTraversal.cycleDetected;

    const sortedSameTenantTuples = [...sameTenantTuples].sort(compareTuples);
    const zedToken = sha256Checksum({
      callerTenantId,
      checkSubject: input.checkSubject,
      checkRelation: input.checkRelation,
      checkObjectType: input.checkObjectType,
      checkObjectId: input.checkObjectId,
      tuples: sortedSameTenantTuples,
    });

    const outboxEventId = sha256Checksum({
      tenantId: callerTenantId,
      zedToken,
      operation: "check_permission",
      allowed,
      crossTenantViolationCount: crossTenantViolations.length,
    });

    const outboxReplayEntry: RebacOutboxReplayEntry = {
      eventId: outboxEventId,
      tenantId: callerTenantId,
      zedToken,
      operation: "check_permission",
      allowed,
      crossTenantViolationCount: crossTenantViolations.length,
      recordedAt: new Date().toISOString(),
    };

    return {
      allowed,
      status,
      matchedRelations,
      effectiveTupleCount: sameTenantTuples.length,
      ignoredCrossTenantTuples: crossTenantViolations,
      crossTenantViolations,
      crossTenantViolationDetected: crossTenantViolations.length > 0,
      hopCount,
      cycleDetected,
      resolutionPath: bestResolutionPath,
      zedToken,
      outboxReplayEntry,
    };
  }

  lookupResources(params: {
    callerTenantId: string;
    subject: string;
    relation: RebacRelation;
    objectType: RebacObjectType;
    tuples: readonly RebacTuple[];
  }): R22RebacLookupResult {
    return evaluateLookupResources(params);
  }
}
