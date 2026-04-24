"use strict";

const k8s = require("@kubernetes/client-node");

const ALLOWED_CORE_V1 = new Set([
  "listNamespacedPod", "readNamespacedPod", "readNamespacedPodStatus",
  "readNamespacedPodLog", "listPodForAllNamespaces",
  "listNamespacedEvent", "readNamespacedEvent", "listEventForAllNamespaces",
  "listNode", "readNode", "readNodeStatus",
  "listNamespace", "readNamespace",
  "listNamespacedService", "readNamespacedService",
  "listNamespacedEndpoints",
  "listNamespacedConfigMap", "readNamespacedConfigMap",
]);

const ALLOWED_APPS_V1 = new Set([
  "listNamespacedDeployment", "readNamespacedDeployment",
  "listNamespacedReplicaSet", "readNamespacedReplicaSet",
  "listNamespacedStatefulSet", "readNamespacedStatefulSet",
  "listNamespacedDaemonSet", "readNamespacedDaemonSet",
]);

const ALLOWED_AUTOSCALING_V2 = new Set([
  "listNamespacedHorizontalPodAutoscaler",
  "readNamespacedHorizontalPodAutoscaler",
]);

function makeReadOnlyClient(apiClient, allowedMethods, clientName) {
  return new Proxy(apiClient, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      if (!allowedMethods.has(prop)) {
        throw new Error(
          `[GUARDRAIL] Blocked mutating K8s call: ${clientName}.${prop}() — ` +
          `this service is READ-ONLY and cannot modify cluster state.`
        );
      }
      return value.bind(target);
    },
  });
}

const kc = new k8s.KubeConfig();
kc.loadFromDefault();

const coreV1       = makeReadOnlyClient(kc.makeApiClient(k8s.CoreV1Api),        ALLOWED_CORE_V1,        "CoreV1Api");
const appsV1       = makeReadOnlyClient(kc.makeApiClient(k8s.AppsV1Api),        ALLOWED_APPS_V1,        "AppsV1Api");
const autoscalingV2 = makeReadOnlyClient(kc.makeApiClient(k8s.AutoscalingV2Api), ALLOWED_AUTOSCALING_V2, "AutoscalingV2Api");

async function getPodStatuses(namespace) {
  const res = await coreV1.listNamespacedPod(namespace);
  return res.body.items.map((pod) => ({
    name: pod.metadata.name,
    phase: pod.status?.phase ?? "Unknown",
    conditions: (pod.status?.conditions ?? []).map((c) => ({
      type: c.type, status: c.status,
      reason: c.reason ?? null, message: c.message ?? null,
    })),
    containerStatuses: (pod.status?.containerStatuses ?? []).map((cs) => ({
      name: cs.name,
      ready: cs.ready,
      restartCount: cs.restartCount,
      state: Object.entries(cs.state ?? {})
        .filter(([, v]) => v != null)
        .reduce((acc, [k, v]) => ({ ...acc, [k]: v }), {}),
    })),
  }));
}

async function getPodEvents(namespace) {
  const res = await coreV1.listNamespacedEvent(namespace);
  return res.body.items
    .filter((e) => e.type === "Warning")
    .sort((a, b) =>
      new Date(b.lastTimestamp ?? b.eventTime) - new Date(a.lastTimestamp ?? a.eventTime)
    )
    .slice(0, 20)
    .map((e) => ({
      reason: e.reason,
      message: e.message,
      involvedObject: `${e.involvedObject.kind}/${e.involvedObject.name}`,
      count: e.count,
      lastTimestamp: e.lastTimestamp ?? e.eventTime,
    }));
}

async function getPodLogs(namespace, podName, lines = 60) {
  try {
    const res = await coreV1.readNamespacedPodLog(
      podName, namespace,
      undefined, false, undefined, undefined, undefined, false, undefined, lines
    );
    return res.body || "(no log output)";
  } catch (err) {
    return `[log fetch error: ${err.message}]`;
  }
}

async function getDeployments(namespace) {
  const res = await appsV1.listNamespacedDeployment(namespace);
  return res.body.items.map((d) => ({
    name: d.metadata.name,
    desired:     d.spec.replicas ?? 1,
    ready:       d.status.readyReplicas ?? 0,
    available:   d.status.availableReplicas ?? 0,
    updated:     d.status.updatedReplicas ?? 0,
    unavailable: d.status.unavailableReplicas ?? 0,
    strategy:    d.spec.strategy?.type ?? "RollingUpdate",
    conditions: (d.status.conditions ?? []).map((c) => ({
      type: c.type, status: c.status,
      reason: c.reason ?? null, message: c.message ?? null,
    })),
  }));
}

async function getHPAs(namespace) {
  try {
    const res = await autoscalingV2.listNamespacedHorizontalPodAutoscaler(namespace);
    return res.body.items.map((h) => ({
      name:            h.metadata.name,
      target:          `${h.spec.scaleTargetRef.kind}/${h.spec.scaleTargetRef.name}`,
      minReplicas:     h.spec.minReplicas ?? 1,
      maxReplicas:     h.spec.maxReplicas,
      currentReplicas: h.status.currentReplicas ?? 0,
      desiredReplicas: h.status.desiredReplicas ?? 0,
      metrics: (h.spec.metrics ?? []).map((m) => ({
        type:   m.type,
        target: m.type === "Resource"
          ? `${m.resource?.name} ${m.resource?.target?.averageUtilization ?? ""}%`
          : m.type,
      })),
      currentMetrics: (h.status.currentMetrics ?? []).map((m) => {
        if (m.type === "Resource" && m.resource) {
          const util = m.resource.current?.averageUtilization;
          const val  = m.resource.current?.averageValue;
          return {
            type: "Resource",
            name: m.resource.name,
            current: util != null ? `${util}%` : (val ?? "—"),
          };
        }
        return { type: m.type };
      }),
      conditions: (h.status.conditions ?? []).map((c) => ({
        type: c.type, status: c.status,
        reason: c.reason ?? null, message: c.message ?? null,
      })),
    }));
  } catch {
    return [];
  }
}

async function getNodes() {
  const res = await coreV1.listNode();
  return res.body.items.map((n) => {
    const ready = (n.status.conditions ?? []).find((c) => c.type === "Ready")?.status === "True";
    return {
      name:         n.metadata.name,
      ready,
      instanceType: n.metadata.labels?.["node.kubernetes.io/instance-type"]
                 ?? n.metadata.labels?.["beta.kubernetes.io/instance-type"]
                 ?? "unknown",
      zone:         n.metadata.labels?.["topology.kubernetes.io/zone"]
                 ?? n.metadata.labels?.["failure-domain.beta.kubernetes.io/zone"]
                 ?? "unknown",
      capacity: {
        cpu:    n.status.capacity?.cpu    ?? "?",
        memory: n.status.capacity?.memory ?? "?",
        pods:   n.status.capacity?.pods   ?? "?",
      },
      allocatable: {
        cpu:    n.status.allocatable?.cpu    ?? "?",
        memory: n.status.allocatable?.memory ?? "?",
      },
    };
  });
}

async function getLiveContext(namespace) {
  const [pods, warningEvents, deployments, hpas, nodes] = await Promise.all([
    getPodStatuses(namespace),
    getPodEvents(namespace),
    getDeployments(namespace),
    getHPAs(namespace),
    getNodes(),
  ]);

  const unhealthyPods = pods.filter(
    (p) =>
      p.phase !== "Running" ||
      p.containerStatuses.some((cs) => !cs.ready || cs.restartCount > 2)
  );

  const logs = {};
  for (const pod of unhealthyPods.slice(0, 3)) {
    logs[pod.name] = await getPodLogs(namespace, pod.name);
  }

  return {
    namespace,
    timestamp: new Date().toISOString(),
    pods,
    warningEvents,
    deployments,
    hpas,
    nodes,
    logs,
  };
}

module.exports = {
  getPodStatuses, getPodEvents, getPodLogs,
  getDeployments, getHPAs, getNodes,
  getLiveContext,
};
