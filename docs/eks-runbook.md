# EKS Incident Runbook

## CrashLoopBackOff

**Symptom:** Pod status shows `CrashLoopBackOff`. Container starts, crashes, and Kubernetes
keeps restarting it with exponential back-off.

**Common Causes:**
1. Application panic on startup (missing env var, DB unreachable, bad config).
2. OOMKilled — the container exceeded its memory limit.
3. Wrong container image tag (`ImagePullBackOff` sometimes transitions to `CrashLoopBackOff`).
4. Liveness probe failing immediately, causing Kubernetes to kill the container.

**Diagnosis:**
```bash
# Check events and state for the pod
kubectl describe pod <pod-name> -n <namespace>

# Tail current logs
kubectl logs <pod-name> -n <namespace> --tail=100

# Tail logs from the *previous* (crashed) container
kubectl logs <pod-name> -n <namespace> --previous --tail=100
```

**Remediation:**
```bash
# If bad env var or config — patch the deployment
kubectl set env deployment/<deployment-name> KEY=VALUE -n <namespace>

# If OOMKilled — increase memory limit
kubectl set resources deployment/<deployment-name> \
  --limits=memory=512Mi -n <namespace>

# Restart all pods in the deployment (rolling)
kubectl rollout restart deployment/<deployment-name> -n <namespace>
```

---

## OOMKilled

**Symptom:** Container status shows `OOMKilled` (exit code 137). Memory limit exceeded.

**Common Causes:**
- Memory limit set too low for the workload.
- Memory leak in application code.
- Sudden traffic spike causing unbounded heap growth.

**Remediation:**
```bash
# Increase memory limit
kubectl patch deployment <deployment-name> -n <namespace> \
  --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/resources/limits/memory","value":"1Gi"}]'
```

---

## ImagePullBackOff / ErrImagePull

**Symptom:** Pod stuck in `ImagePullBackOff` or `ErrImagePull`.

**Common Causes:**
1. Image tag does not exist in the registry.
2. Missing `imagePullSecret` for a private ECR repository.
3. Node cannot reach ECR — check NAT gateway / VPC endpoint.

**Remediation:**
```bash
# Verify the image exists
aws ecr describe-images --repository-name <repo> --image-ids imageTag=<tag>

# Attach pull secret to the service account
kubectl patch serviceaccount default -n <namespace> \
  -p '{"imagePullSecrets": [{"name": "ecr-secret"}]}'
```

---

## Pod Pending (Insufficient Resources)

**Symptom:** Pod stays in `Pending`. Events show `0/N nodes are available: N Insufficient cpu`.

**Remediation:**
```bash
# Check cluster-autoscaler is running
kubectl get pods -n kube-system -l app=cluster-autoscaler

# Force scale-up by describing the pending pod (autoscaler watches this)
kubectl describe pod <pod-name> -n <namespace>

# Manual node group scale (if autoscaler is disabled)
aws eks update-nodegroup-config \
  --cluster-name <cluster> \
  --nodegroup-name <nodegroup> \
  --scaling-config minSize=2,maxSize=10,desiredSize=4
```

---

## High Restart Count

**Symptom:** `kubectl get pods` shows RESTARTS > 5.

**Investigation checklist:**
1. `kubectl logs --previous` — look for panic / OOM / signal 9.
2. Check liveness probe thresholds — `initialDelaySeconds` too small?
3. Check resource limits — is the container being OOMKilled?

**Remediation:**
```bash
# Increase liveness probe grace period
kubectl patch deployment <deployment-name> -n <namespace> \
  --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/livenessProbe/initialDelaySeconds","value":60}]'
```
