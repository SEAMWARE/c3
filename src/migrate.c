//
// FILE            migrate.c
//
// Copyright 2026 Seamware
// SPDX-License-Identifier: Apache-2.0
//
// Migrate - another broker's database into a broker c3 keeps: Orion (NGSIv2) or Orion-LD, read by coraine's readers
// (tools/migrate: orionExport.py, orionldExport.py) into a migration stream, written into the target's stores by
// coraine-import while the target does not run (coraine doc/migration.md). The source is only read.
//
//   GET  /api/run/migrate              what a migration needs here (the readers, python and its modules) and the
//                                      migration that runs or ran last
//   GET  /api/run/migrate/target?name= the target's store: holds data already (true, false, null: not known); the
//                                      longest tenant name it takes (tenantMax: 63 - 18 - its database prefix)
//   GET  /api/run/migrate/log          the last migration's (or scan's) log
//   POST /api/run/migrate/scan         {the source, the target, the answers}: the reader's --scan with the answers given
//                                      (Orion: the @context and the renames c3 writes; both: the tenants' renames and
//                                      --tenantMax, the target's). Answered when it ends.
//   POST /api/run/migrate/start        {the same, backup}: the target held against a start, backed up when asked
//                                      ("now"), the export, coraine-import, and - from Orion - the target's default user
//                                      @context the one c3 wrote, the NGSIv2 API on. 202; GET /api/run/migrate follows it
//
// The body: {"source": "orion" | "orionld", "mongo": "<MongoDB URI>", "db": "<the prefix the source ran with>",
//            "troe": "<libpq connection string>" (Orion-LD's history; none: no history), "tenants": [...] (none: all),
//            "target": "<a broker kept>", "context": "<a @context URL or file>" (Orion: the user's own, the base of the
//            one c3 writes), "terms": {"<short>": "<IRI>"} (added to it), "vocab": true|false,
//            "rename": {"entityTypes": {...}, "attributeNames": {...}, "metadataNames": {...}, "tenants": {...}} (Orion-LD:
//            tenants only),
//            "relationships": [...], "idRule": "...", "idRuleAll": true|false, "backup": "have" | "empty" | "now"}
//
// Where it lives: <run>/<target>/migrate/ - context.jsonld (the @context c3 writes: the user's and the terms added;
// after an Orion migration the target's --defaultUserContext), rename.json, scan.json, stream.ndjson, migrate.log;
// <run>/<target>/backups/<time>/ - a backup taken before an import (run.c, runMigrateBackup).
//
// The readers: $C3_MIGRATE_DIR, else /opt/seamware/tools/migrate, else the coraine clone Compile builds from
// (<clones>/coraine/tools/migrate), else ~/git/coraine/tools/migrate. They are Python 3: pymongo, and psycopg for
// Orion-LD's history.
//
// One migration (or scan) at a time.
//
#include <errno.h>                               // errno
#include <fcntl.h>                               // open
#include <pthread.h>                             // pthread_*
#include <signal.h>                              // kill
#include <stdarg.h>                              // va_list
#include <stdio.h>                               // snprintf
#include <stdlib.h>                              // free, getenv
#include <string.h>                              // strcmp, strlen
#include <sys/stat.h>                            // stat
#include <sys/wait.h>                            // waitpid
#include <time.h>                                // time
#include <unistd.h>                              // access, usleep

#include "corAlloc/corAllocStrdup.h"             // corAllocStrdup
#include "corAlloc/corAllocBufferInit.h"         // corAllocBufferInit
#include "corAlloc/corAllocBufferReset.h"        // corAllocBufferReset
#include "corJson/CorJson.h"                     // CorJson
#include "corJson/corJsonCreate.h"               // corJsonCreate
#include "corJson/corJsonParse.h"                // corJsonParse
#include "corJson/corJsonRender.h"               // corJsonFastRender
#include "corJson/corJsonRenderSize.h"           // corJsonFastRenderSize
#include "corTree/CorNode.h"                     // CorNode
#include "corTree/corTreeLookup.h"               // corTreeLookup

#include "c3.h"



// -----------------------------------------------------------------------------
//
// Ask - a request's body, checked
//
typedef struct Ask
{
  char      source[16];                          // orion, orionld
  char      mongo[1024];
  char      db[65];
  char      troe[1024];                          // orionld: the history's connection string; "": none
  char      tenants[2048];                       // comma-separated ("default": the default one); "": all
  char      target[65];
  char      tenantMax[16];                       // the longest tenant name the target takes; "": not known
  char      context[1024];                       // orion: the user's @context, a URL or a file; "": none
  CorNode*  termsP;                              // orion: {short: IRI}
  bool      vocab;
  CorNode*  renameP;                             // orion: {entityTypes, attributeNames, metadataNames}
  char      relationships[4096];                 // comma-separated
  char      idRule[512];
  bool      idRuleAll;
  char      backup[8];                           // have, empty, now
} Ask;



// -----------------------------------------------------------------------------
//
// Job - the migration that runs (or ran last); one at a time (scans too)
//
typedef struct Job
{
  bool    busy;                                  // a scan or a migration runs
  bool    ran;                                   // a migration ran since c3 started
  char    target[65];
  char    source[16];
  char    state[16];                             // running, done, failed
  char    step[16];                              // backup, export, import, settings, done
  char    why[1024];
  char    warnings[2048];                        // what was left out or refused - the log says which
  char    backupDir[2400];
  char    logPath[2400];
  int     exportStatus;                          // -1: not run
  int     importStatus;
  time_t  started;
  time_t  ended;
  Ask     ask;                                   // the start's (its CorNodes are not kept: the files are written before)
} Job;

static pthread_mutex_t jMutex = PTHREAD_MUTEX_INITIALIZER;
static Job             job;



// -----------------------------------------------------------------------------
//
// toolsFind - the readers' directory ("": none) and python3: c3's own (an installation's <prefix>/libexec/venv - the
// Homebrew formula's, with pymongo) before the one in $PATH
//
static void toolsFind(char* dir, int dirLen, char* python, int pythonLen)
{
  char        cand[4][2048];
  char        clones[1024] = "";
  const char* env  = getenv("C3_MIGRATE_DIR");
  const char* home = getenv("HOME");
  int         n    = 0;

  if ((env != NULL) && (env[0] != 0))
    snprintf(cand[n++], sizeof(cand[0]), "%s", env);
  snprintf(cand[n++], sizeof(cand[0]), "/opt/seamware/tools/migrate");
  compileClonesDir(clones, sizeof(clones));
  if (clones[0] != 0)
    snprintf(cand[n++], sizeof(cand[0]), "%s/coraine/tools/migrate", clones);
  if (home != NULL)
    snprintf(cand[n++], sizeof(cand[0]), "%s/git/coraine/tools/migrate", home);

  dir[0] = 0;
  for (int ix = 0; ix < n; ix++)
  {
    char probe[2200];
    snprintf(probe, sizeof(probe), "%s/orionExport.py", cand[ix]);
    if (access(probe, R_OK) == 0)
    {
      snprintf(dir, dirLen, "%s", cand[ix]);
      break;
    }
  }

  char own[4200] = "";
  int  wl  = strlen(c3WwwDir);
  int  sl  = sizeof("/share/c3/www") - 1;
  if ((wl > sl) && (strcmp(&c3WwwDir[wl - sl], "/share/c3/www") == 0))            // installed: <prefix>/share/c3/www
    snprintf(own, sizeof(own), "%.*s/libexec/venv/bin/python3", wl - sl, c3WwwDir);
  if ((own[0] != 0) && (access(own, X_OK) == 0))   // the venv's own path, not resolved: its python3 is a link
    snprintf(python, pythonLen, "%s", own);
  else if (inPath("python3", python, pythonLen) == false)
    python[0] = 0;
}

//
// pythonHas - can this python import the module?
//
static bool pythonHas(const char* python, const char* module)
{
  char  out[512];
  char  code[128];
  char* argv[] = { (char*) python, (char*) "-c", code, NULL };

  snprintf(code, sizeof(code), "import %s", module);
  int status = runCapture(argv, out, sizeof(out), 20);
  return (status != -1) && WIFEXITED(status) && (WEXITSTATUS(status) == 0);
}



// -----------------------------------------------------------------------------
//
// migrateDir - <run>/<target>/migrate (made); false: no run directory
//
static bool migrateDir(const char* target, char* out, int outLen)
{
  char run[2048];

  if (dataHome("run", run, sizeof(run)) == false)
    return false;
  snprintf(out, outLen, "%s/%s/migrate", run, target);
  return dirsMake(out);
}



// -----------------------------------------------------------------------------
//
// logAppend - a line of c3's into the log
//
static void logAppend(const char* path, const char* fmt, ...) __attribute__((format(printf, 2, 3)));
static void logAppend(const char* path, const char* fmt, ...)
{
  FILE* fP = fopen(path, "a");
  if (fP == NULL)
    return;

  char    t[32];
  va_list ap;
  isoTime(time(NULL), t, sizeof(t));
  va_start(ap, fmt);
  fprintf(fP, "c3: %s ", t);
  vfprintf(fP, fmt, ap);
  fprintf(fP, "\n");
  va_end(ap);
  fclose(fP);
}

//
// secretHidden - an argument as the log shows it: a URI's password and a connection string's password= as ***
//
static void secretHidden(const char* arg, char* out, int outLen)
{
  snprintf(out, outLen, "%s", arg);

  char* scheme = strstr(out, "://");
  char* at     = (scheme != NULL) ? strchr(scheme + 3, '@') : NULL;
  char* colon  = (at != NULL) ? memchr(scheme + 3, ':', at - (scheme + 3)) : NULL;
  if (colon != NULL)
  {
    char rest[2048];
    snprintf(rest, sizeof(rest), "%s", at);
    snprintf(colon + 1, outLen - (colon + 1 - out), "***%s", rest);
  }

  char* pw = strstr(out, "password=");
  if (pw != NULL)
  {
    char  rest[2048] = "";
    char* end        = strpbrk(pw + 9, " \t");
    if (end != NULL)
      snprintf(rest, sizeof(rest), "%s", end);
    snprintf(pw + 9, outLen - (pw + 9 - out), "***%s", rest);
  }
}

//
// runToLog - a program, its stdout and stderr appended to the log; its exit status, -1: not run or killed at 'timeoutS'
//
static int runToLog(char* const argv[], const char* logPath, int timeoutS)
{
  Str cmd = { NULL, 0, 0 };
  for (int ix = 0; argv[ix] != NULL; ix++)
  {
    char shown[2048];
    secretHidden(argv[ix], shown, sizeof(shown));
    if (ix > 0)
      strAdd(&cmd, " ");
    shellQuote(&cmd, shown);
  }
  logAppend(logPath, "%s", cmd.s);
  strFree(&cmd);

  int fd = open(logPath, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
  if (fd == -1)
    return -1;

  char**    env = envClean(NULL);
  ProcSpawn sp  = { argv, env, fd, NULL, true, false, SIGTERM };
  pid_t     pid = procSpawn(&sp);
  close(fd);
  free(env);

  if (pid < 0)
    return -1;

  int    status   = -1;
  time_t deadline = time(NULL) + timeoutS;

  while (true)
  {
    pid_t w = waitpid(pid, &status, WNOHANG);
    if (w == pid)
      break;
    if ((w == -1) && (errno != EINTR))
      return -1;
    if (time(NULL) > deadline)
    {
      kill(-pid, SIGKILL);
      waitpid(pid, &status, 0);
      logAppend(logPath, "killed: it ran longer than %d s", timeoutS);
      return -1;
    }
    usleep(200 * 1000);
  }

  return status;
}

static int exitCode(int status)
{
  return ((status != -1) && WIFEXITED(status)) ? WEXITSTATUS(status) : -1;
}



// -----------------------------------------------------------------------------
//
// askParse - the body, checked; false: why (400)
//
static bool str(CorNode* oP, const char* name, char* out, int outLen, bool required, char* err, int errLen)
{
  CorNode* nP = corTreeLookup(oP, name);

  out[0] = 0;
  if ((nP == NULL) || (nP->type == CorNull))
  {
    if (required)
      snprintf(err, errLen, "\"%s\" is needed", name);
    return !required;
  }
  if ((nP->type != CorString) || ((int) strlen(nP->value.s) >= outLen))
  {
    snprintf(err, errLen, "\"%s\" is a string of at most %d characters", name, outLen - 1);
    return false;
  }
  snprintf(out, outLen, "%s", nP->value.s);
  return true;
}

static bool boolean(CorNode* oP, const char* name, bool* out, char* err, int errLen)
{
  CorNode* nP = corTreeLookup(oP, name);

  *out = false;
  if ((nP == NULL) || (nP->type == CorNull))
    return true;
  if (nP->type != CorBoolean)
  {
    snprintf(err, errLen, "\"%s\" is true or false", name);
    return false;
  }
  *out = nP->value.b;
  return true;
}

//
// list - an array of names as a comma-separated list; a name with a comma, blank or nothing is refused
//
static bool list(CorNode* oP, const char* name, char* out, int outLen, bool tenants, char* err, int errLen)
{
  CorNode* nP = corTreeLookup(oP, name);
  int      o  = 0;

  out[0] = 0;
  if ((nP == NULL) || (nP->type == CorNull))
    return true;
  if (nP->type != CorArray)
  {
    snprintf(err, errLen, "\"%s\" is an array of names", name);
    return false;
  }

  for (CorNode* cP = nP->value.head; cP != NULL; cP = cP->next)
  {
    const char* v = (cP->type == CorString) ? cP->value.s : NULL;

    if ((v != NULL) && tenants && (v[0] == 0))
      v = "default";                             // the readers' name of the default tenant
    if ((v == NULL) || (v[0] == 0) || (strpbrk(v, ", \t\n") != NULL))
    {
      snprintf(err, errLen, "\"%s\": each one a name, without commas or blanks", name);
      return false;
    }
    int n = snprintf(&out[o], outLen - o, "%s%s", (o > 0) ? "," : "", v);
    if (n >= outLen - o)
    {
      snprintf(err, errLen, "\"%s\" is too long", name);
      return false;
    }
    o += n;
  }

  return true;
}

static bool askParse(CorHttpConn* connP, Ask* aP, bool start, char* err, int errLen)
{
  memset(aP, 0, sizeof(*aP));

  if (connP->bodyRefused || (connP->body.s == NULL) || (connP->body.len == 0))
  {
    snprintf(err, errLen, "a JSON object is expected as the body");
    return false;
  }

  CorJson json;
  corJsonCreate(&json, &connP->alloc);
  CorNode* oP = corJsonParse(&json, corAllocStrdup(&connP->alloc, connP->body.s));

  if ((oP == NULL) || (oP->type != CorObject))
  {
    snprintf(err, errLen, "a JSON object is expected as the body");
    return false;
  }

  if (!str(oP, "source", aP->source, sizeof(aP->source), true, err, errLen) ||
      !str(oP, "mongo", aP->mongo, sizeof(aP->mongo), true, err, errLen) ||
      !str(oP, "db", aP->db, sizeof(aP->db), false, err, errLen) ||
      !str(oP, "troe", aP->troe, sizeof(aP->troe), false, err, errLen) ||
      !list(oP, "tenants", aP->tenants, sizeof(aP->tenants), true, err, errLen) ||
      !str(oP, "target", aP->target, sizeof(aP->target), true, err, errLen) ||
      !str(oP, "context", aP->context, sizeof(aP->context), false, err, errLen) ||
      !boolean(oP, "vocab", &aP->vocab, err, errLen) ||
      !list(oP, "relationships", aP->relationships, sizeof(aP->relationships), false, err, errLen) ||
      !str(oP, "idRule", aP->idRule, sizeof(aP->idRule), false, err, errLen) ||
      !boolean(oP, "idRuleAll", &aP->idRuleAll, err, errLen) ||
      !str(oP, "backup", aP->backup, sizeof(aP->backup), start, err, errLen))
    return false;

  int tenantMax = runMigrateTenantMax(aP->target);
  aP->tenantMax[0] = 0;
  if (tenantMax > 0)
    snprintf(aP->tenantMax, sizeof(aP->tenantMax), "%d", tenantMax);

  if ((strcmp(aP->source, "orion") != 0) && (strcmp(aP->source, "orionld") != 0))
  {
    snprintf(err, errLen, "\"source\" is orion (NGSIv2) or orionld");
    return false;
  }
  if ((strncmp(aP->mongo, "mongodb://", 10) != 0) && (strncmp(aP->mongo, "mongodb+srv://", 14) != 0))
  {
    snprintf(err, errLen, "\"mongo\" is a MongoDB URI: mongodb://host:port");
    return false;
  }
  if (aP->db[0] == 0)
    snprintf(aP->db, sizeof(aP->db), "orion");
  if ((aP->db[0] == '-') || (strpbrk(aP->db, " /\\.\"$") != NULL))
  {
    snprintf(err, errLen, "\"db\" is a MongoDB database name prefix (Orion's -db)");
    return false;
  }
  if ((aP->troe[0] != 0) && (strcmp(aP->source, "orionld") != 0))
  {
    snprintf(err, errLen, "\"troe\" is Orion-LD's history - Orion keeps none");
    return false;
  }
  if (aP->idRule[0] == 0)
    snprintf(aP->idRule, sizeof(aP->idRule), "{id}");
  if (strstr(aP->idRule, "{id}") == NULL)
  {
    snprintf(err, errLen, "\"idRule\" holds {id}");
    return false;
  }
  if (start && (strcmp(aP->backup, "have") != 0) && (strcmp(aP->backup, "empty") != 0) && (strcmp(aP->backup, "now") != 0))
  {
    snprintf(err, errLen, "\"backup\": have (a backup is taken), empty (the target holds nothing) or now (c3 takes one)");
    return false;
  }

  //
  // The terms: {short: IRI} - an IRI is "scheme:..." without blanks
  //
  aP->termsP = corTreeLookup(oP, "terms");
  if ((aP->termsP != NULL) && (aP->termsP->type == CorNull))
    aP->termsP = NULL;
  if ((aP->termsP != NULL) && (aP->termsP->type != CorObject))
  {
    snprintf(err, errLen, "\"terms\" is an object: {short name: IRI}");
    return false;
  }
  for (CorNode* tP = (aP->termsP != NULL) ? aP->termsP->value.head : NULL; tP != NULL; tP = tP->next)
  {
    const char* colon = (tP->type == CorString) ? strchr(tP->value.s, ':') : NULL;
    if ((tP->name[0] == 0) || (colon == NULL) || (colon == tP->value.s) || (strpbrk(tP->value.s, " \t\n\"<>") != NULL))
    {
      snprintf(err, errLen, "\"terms\": '%s' needs an IRI as its long name (scheme:...)", tP->name);
      return false;
    }
  }

  //
  // The renames: {entityTypes: {old: new}, attributeNames: ..., metadataNames: ..., tenants: ...} - the reader checks each
  // new name
  //
  aP->renameP = corTreeLookup(oP, "rename");
  if ((aP->renameP != NULL) && (aP->renameP->type == CorNull))
    aP->renameP = NULL;
  if (aP->renameP != NULL)
  {
    bool ok = (aP->renameP->type == CorObject);
    for (CorNode* kP = ok ? aP->renameP->value.head : NULL; ok && (kP != NULL); kP = kP->next)
    {
      ok = ((strcmp(kP->name, "entityTypes") == 0) || (strcmp(kP->name, "attributeNames") == 0) || (strcmp(kP->name, "metadataNames") == 0) ||
            (strcmp(kP->name, "tenants") == 0)) && (kP->type == CorObject);
      for (CorNode* rP = ok ? kP->value.head : NULL; ok && (rP != NULL); rP = rP->next)
        ok = (rP->type == CorString) && (rP->value.s[0] != 0);
    }
    if (!ok)
    {
      snprintf(err, errLen, "\"rename\" is {\"entityTypes\": {old: new}, \"attributeNames\": {...}, \"metadataNames\": {...}, \"tenants\": {...}}");
      return false;
    }
  }

  bool namesRenamed = false;                     // Orion-LD's names are NGSI-LD's already - its tenants may need a new name
  for (CorNode* kP = (aP->renameP != NULL) ? aP->renameP->value.head : NULL; kP != NULL; kP = kP->next)
    namesRenamed |= (strcmp(kP->name, "tenants") != 0) && (kP->value.head != NULL);
  if ((strcmp(aP->source, "orionld") == 0) && ((aP->termsP != NULL) || namesRenamed || (aP->context[0] != 0) || aP->vocab))
  {
    snprintf(err, errLen, "an Orion-LD database holds NGSI-LD already: no @context, terms or renames but of tenants");
    return false;
  }

  return true;
}



// -----------------------------------------------------------------------------
//
// filesWrite - the @context c3 writes (Orion: context.jsonld - the user's, inlined when it is a file, then the terms
// added) and rename.json (Orion-LD: its tenants only). 'ctx'/'ren' get their paths, "" when there is nothing to write.
// false: why
//
static bool fileWrite(const char* path, const char* text, char* err, int errLen)
{
  FILE* fP = fopen(path, "w");
  if ((fP == NULL) || (fputs(text, fP) < 0) || (fclose(fP) != 0))
  {
    snprintf(err, errLen, "cannot write %s: %s", path, strerror(errno));
    return false;
  }
  return true;
}

static bool filesWrite(const Ask* aP, const char* dir, char* ctx, int ctxLen, char* ren, int renLen, char* err, int errLen)
{
  char stale[2600];

  ctx[0] = ren[0] = 0;
  snprintf(stale, sizeof(stale), "%s/context.jsonld", dir); unlink(stale);    // a scan's before: these answers only
  snprintf(stale, sizeof(stale), "%s/rename.json", dir);    unlink(stale);

  bool terms = (aP->termsP != NULL) && (aP->termsP->value.head != NULL);
  if ((aP->context[0] != 0) || terms)
  {
    Str s = { NULL, 0, 0 };

    strAdd(&s, "{\n  \"@context\": [");
    bool first = true;

    if (aP->context[0] != 0)
    {
      if ((strncmp(aP->context, "http://", 7) == 0) || (strncmp(aP->context, "https://", 8) == 0))
        strAddJson(&s, aP->context);
      else
      {
        //
        // A file: inlined - the broker loads its default user context by itself, a file elsewhere it may not see (a
        // container), and the reader too
        //
        char* text = fileText(aP->context);
        if (text == NULL)
        {
          snprintf(err, errLen, "the @context %s cannot be read: %s", aP->context, strerror(errno));
          strFree(&s);
          return false;
        }

        CorAlloc alloc;
        char     buf[8192];
        corAllocBufferInit(&alloc, buf, sizeof(buf), 64 * 1024 * 1024, NULL, "c3 migrate");
        CorJson  json;
        corJsonCreate(&json, &alloc);
        CorNode* docP = corJsonParse(&json, corAllocStrdup(&alloc, text));
        CorNode* cP   = (docP != NULL) && (docP->type == CorObject) ? corTreeLookup(docP, "@context") : NULL;
        free(text);

        if (cP == NULL)
        {
          snprintf(err, errLen, "%s holds no JSON object with an \"@context\"", aP->context);
          corAllocBufferReset(&alloc, false);
          strFree(&s);
          return false;
        }

        //
        // Its @context's value - an array's members each, else the value
        //
        char* out = malloc(corJsonFastRenderSize(cP) + 1);
        if (cP->type == CorArray)
        {
          for (CorNode* mP = cP->value.head; mP != NULL; mP = mP->next)
          {
            corJsonFastRender(mP, out);
            if (!first) strAdd(&s, ", ");
            strAdd(&s, out);
            first = false;
          }
        }
        else
        {
          corJsonFastRender(cP, out);
          strAdd(&s, out);
        }
        free(out);
        corAllocBufferReset(&alloc, false);
      }
      first = false;
    }

    if (terms)
    {
      strAdd(&s, first ? "\n    {" : ",\n    {");
      for (CorNode* tP = aP->termsP->value.head; tP != NULL; tP = tP->next)
      {
        strAdd(&s, "\n      ");
        strAddJson(&s, tP->name);
        strAdd(&s, ": ");
        strAddJson(&s, tP->value.s);
        if (tP->next != NULL) strAdd(&s, ",");
      }
      strAdd(&s, "\n    }");
    }
    strAdd(&s, "\n  ]\n}\n");

    snprintf(ctx, ctxLen, "%s/context.jsonld", dir);
    bool ok = fileWrite(ctx, s.s, err, errLen);
    strFree(&s);
    if (!ok)
      return false;
  }

  if ((aP->renameP != NULL) && (aP->renameP->value.head != NULL))
  {
    Str s = { NULL, 0, 0 };

    strAdd(&s, "{");
    for (CorNode* kP = aP->renameP->value.head; kP != NULL; kP = kP->next)
    {
      strAdd(&s, "\n  ");
      strAddJson(&s, kP->name);
      strAdd(&s, ": {");
      for (CorNode* rP = kP->value.head; rP != NULL; rP = rP->next)
      {
        strAddJson(&s, rP->name);
        strAdd(&s, ": ");
        strAddJson(&s, rP->value.s);
        if (rP->next != NULL) strAdd(&s, ", ");
      }
      strAdd(&s, (kP->next != NULL) ? "}," : "}");
    }
    strAdd(&s, "\n}\n");

    snprintf(ren, renLen, "%s/rename.json", dir);
    bool ok = fileWrite(ren, s.s, err, errLen);
    strFree(&s);
    if (!ok)
      return false;
  }

  return true;
}



// -----------------------------------------------------------------------------
//
// readerArgv - the reader's command: python3, the reader, its options; 'out' --out; 'scan' --scan. The strings are
// in 'buf' (kept by the caller while the command runs)
//
typedef struct ReaderArgs
{
  char*  v[32];
  char   reader[2300];
  char   python[1024];
} ReaderArgs;

static void readerArgv(const Ask* aP, const char* toolsDir, const char* python, const char* ctx, const char* ren, const char* out, bool scan, ReaderArgs* rP)
{
  int n = 0;

  snprintf(rP->python, sizeof(rP->python), "%s", python);
  snprintf(rP->reader, sizeof(rP->reader), "%s/%s", toolsDir, (strcmp(aP->source, "orion") == 0) ? "orionExport.py" : "orionldExport.py");

  rP->v[n++] = rP->python;
  rP->v[n++] = rP->reader;
  rP->v[n++] = (char*) "--mongo";  rP->v[n++] = (char*) aP->mongo;
  rP->v[n++] = (char*) "--db";     rP->v[n++] = (char*) aP->db;
  if (aP->tenants[0] != 0)         { rP->v[n++] = (char*) "--tenants"; rP->v[n++] = (char*) aP->tenants; }

  if (strcmp(aP->source, "orion") == 0)
  {
    if (ctx[0] != 0)               { rP->v[n++] = (char*) "--context"; rP->v[n++] = (char*) ctx; }
    if (aP->vocab)                 rP->v[n++] = (char*) "--vocab";
    if (ren[0] != 0)               { rP->v[n++] = (char*) "--rename"; rP->v[n++] = (char*) ren; }
    if (aP->relationships[0] != 0) { rP->v[n++] = (char*) "--relationships"; rP->v[n++] = (char*) aP->relationships; }
    rP->v[n++] = (char*) "--idRule"; rP->v[n++] = (char*) aP->idRule;
    if (aP->idRuleAll)             rP->v[n++] = (char*) "--idRuleAll";
  }
  else
  {
    rP->v[n++] = (char*) "--troe"; rP->v[n++] = (char*) ((aP->troe[0] != 0) ? aP->troe : "none");
    if (ren[0] != 0)               { rP->v[n++] = (char*) "--rename"; rP->v[n++] = (char*) ren; }   // its tenants
  }
  if (aP->tenantMax[0] != 0)       { rP->v[n++] = (char*) "--tenantMax"; rP->v[n++] = (char*) aP->tenantMax; }
  if (scan)                        rP->v[n++] = (char*) "--scan";

  rP->v[n++] = (char*) "--out";    rP->v[n++] = (char*) out;
  rP->v[n]   = NULL;
}

//
// toolsCheck - the reader and python with what it imports; false: why (with how to get it)
//
static bool toolsCheck(const char* source, bool history, char* dir, int dirLen, char* python, int pythonLen, char* err, int errLen)
{
  toolsFind(dir, dirLen, python, pythonLen);

  if (dir[0] == 0)
    snprintf(err, errLen, "coraine's migration readers (tools/migrate) are not here: clone coraine under Compile's Source, or set C3_MIGRATE_DIR");
  else if (python[0] == 0)
    snprintf(err, errLen, "no python3 in $PATH - the readers are Python 3");
  else if (pythonHas(python, "pymongo") == false)
    snprintf(err, errLen, "python3 has no pymongo: pip install pymongo");
  else if ((strcmp(source, "orionld") == 0) && history && !pythonHas(python, "psycopg") && !pythonHas(python, "psycopg2"))
    snprintf(err, errLen, "python3 has no psycopg (for Orion-LD's history): pip install psycopg");
  else
    return true;

  return false;
}



// -----------------------------------------------------------------------------
//
// jobRender - "job": the migration that runs or ran last (jMutex held)
//
static void jobRender(Str* sP)
{
  char t[32];

  if (!job.ran)
  {
    strAdd(sP, "null");
    return;
  }

  strAdd(sP, "{\"target\": ");    strAddJson(sP, job.target);
  strAdd(sP, ", \"source\": ");   strAddJson(sP, job.source);
  strAdd(sP, ", \"state\": ");    strAddJson(sP, job.state);
  strAdd(sP, ", \"step\": ");     strAddJson(sP, job.step);
  strAdd(sP, ", \"why\": ");      strAddJson(sP, (job.why[0] != 0) ? job.why : NULL);
  strAdd(sP, ", \"warnings\": "); strAddJson(sP, (job.warnings[0] != 0) ? job.warnings : NULL);
  strAdd(sP, ", \"backup\": ");   strAddJson(sP, (job.backupDir[0] != 0) ? job.backupDir : NULL);
  strAdd(sP, ", \"log\": ");      strAddJson(sP, job.logPath);
  strAddf(sP, ", \"exportStatus\": %d, \"importStatus\": %d", job.exportStatus, job.importStatus);
  isoTime(job.started, t, sizeof(t));
  strAddf(sP, ", \"started\": \"%s\"", t);
  if (job.ended != 0) { isoTime(job.ended, t, sizeof(t)); strAddf(sP, ", \"ended\": \"%s\"}", t); }
  else                strAdd(sP, ", \"ended\": null}");
}

static void jobStep(const char* step)
{
  pthread_mutex_lock(&jMutex);
  snprintf(job.step, sizeof(job.step), "%s", step);
  pthread_mutex_unlock(&jMutex);
}

static void jobWarn(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
static void jobWarn(const char* fmt, ...)
{
  char    line[512];
  va_list ap;

  va_start(ap, fmt);
  vsnprintf(line, sizeof(line), fmt, ap);
  va_end(ap);

  pthread_mutex_lock(&jMutex);
  int o = strlen(job.warnings);
  snprintf(&job.warnings[o], sizeof(job.warnings) - o, "%s%s", (o > 0) ? "\n" : "", line);
  pthread_mutex_unlock(&jMutex);
}

static void jobEnd(const char* state, const char* why)
{
  pthread_mutex_lock(&jMutex);
  snprintf(job.state, sizeof(job.state), "%s", state);
  snprintf(job.why, sizeof(job.why), "%s", (why != NULL) ? why : "");
  job.ended = time(NULL);
  job.busy  = false;
  pthread_mutex_unlock(&jMutex);
}



// -----------------------------------------------------------------------------
//
// startThread - the migration: backup (asked), export, import, the target's settings; the target let go at the end
//
static void* startThread(void* vP)
{
  (void) vP;
  Ask   a;
  char  dir[2400];
  char  tools[2048];
  char  python[1024];
  char  ctx[2500] = "";
  char  ren[2500] = "";
  char  stream[2500];
  char  log[2400];
  char  err[1024] = "";

  pthread_mutex_lock(&jMutex);
  a = job.ask;
  snprintf(log, sizeof(log), "%s", job.logPath);
  pthread_mutex_unlock(&jMutex);

  migrateDir(a.target, dir, sizeof(dir));
  toolsFind(tools, sizeof(tools), python, sizeof(python));
  snprintf(stream, sizeof(stream), "%s/stream.ndjson", dir);

  //
  // The files the scan request wrote (context.jsonld, rename.json) - written again by the start request just before
  //
  struct stat st;
  snprintf(ctx, sizeof(ctx), "%s/context.jsonld", dir);
  snprintf(ren, sizeof(ren), "%s/rename.json", dir);
  if (stat(ctx, &st) != 0) ctx[0] = 0;
  if (stat(ren, &st) != 0) ren[0] = 0;

  //
  // The backup, when asked
  //
  if (strcmp(a.backup, "now") == 0)
  {
    char   run[2048];
    char   stamp[32];
    char   bdir[2400];
    time_t now = time(NULL);

    jobStep("backup");
    strftime(stamp, sizeof(stamp), "%Y%m%d-%H%M%S", localtime(&now));
    dataHome("run", run, sizeof(run));
    snprintf(bdir, sizeof(bdir), "%s/%s/backups/%s", run, a.target, stamp);
    logAppend(log, "backup of '%s' into %s", a.target, bdir);

    pthread_mutex_lock(&jMutex);
    snprintf(job.backupDir, sizeof(job.backupDir), "%s", bdir);
    pthread_mutex_unlock(&jMutex);

    if (runMigrateBackup(a.target, bdir, log, err, sizeof(err)) == false)
    {
      logAppend(log, "backup failed: %s - nothing imported", err);
      runMigrateClaim(a.target, false, err, sizeof(err));
      jobEnd("failed", err);
      return NULL;
    }
    logAppend(log, "backup done: %s", bdir);
  }

  //
  // The export - the source is only read
  //
  jobStep("export");
  unlink(stream);
  ReaderArgs r;
  readerArgv(&a, tools, python, ctx, ren, stream, false, &r);
  int status = runToLog(r.v, log, 12 * 3600);
  int code   = exitCode(status);

  pthread_mutex_lock(&jMutex);
  job.exportStatus = code;
  pthread_mutex_unlock(&jMutex);

  if ((code != 0) && (code != 1))
  {
    snprintf(err, sizeof(err), "the export failed (exit code %d) - the log says why; nothing imported", code);
    logAppend(log, "%s", err);
    runMigrateClaim(a.target, false, err, sizeof(err));
    jobEnd("failed", err);
    return NULL;
  }
  if (code == 1)
    jobWarn("the export left entities out - the log names them");

  //
  // The import, into the target's stores
  //
  jobStep("import");
  code = runMigrateImport(a.target, stream, log, err, sizeof(err));

  pthread_mutex_lock(&jMutex);
  job.importStatus = code;
  pthread_mutex_unlock(&jMutex);

  if ((code != 0) && (code != 1))
  {
    if (code != -1)
      snprintf(err, sizeof(err), "coraine-import failed (exit code %d) - the log says why", code);
    logAppend(log, "%s", err);
    runMigrateClaim(a.target, false, err, sizeof(err));
    jobEnd("failed", err);
    return NULL;
  }
  if (code == 1)
    jobWarn("coraine-import refused records - the log names each one");

  //
  // From Orion: the target serves the names of both APIs by the @context c3 wrote, and the NGSIv2 API
  //
  if (strcmp(a.source, "orion") == 0)
  {
    jobStep("settings");
    if (runMigrateSettings(a.target, (ctx[0] != 0) ? ctx : NULL, true, err, sizeof(err)) == false)
      jobWarn("the target's settings are not changed: %s", err);
    else
      logAppend(log, "'%s': the NGSIv2 API on%s%s", a.target, (ctx[0] != 0) ? ", its default user @context " : "", ctx);
  }

  runMigrateClaim(a.target, false, err, sizeof(err));
  jobStep("done");
  logAppend(log, "migration into '%s' done", a.target);
  jobEnd("done", NULL);
  return NULL;
}



// -----------------------------------------------------------------------------
//
// Scan - answered from a thread of its own (the request suspended meanwhile)
//
typedef struct Scan
{
  CorHttpConn*  connP;
  Ask           ask;
  char          ctx[2500];
  char          ren[2500];
  char          dir[2400];
  char          tools[2048];
  char          python[1024];
} Scan;

static void* scanThread(void* vP)
{
  Scan* sP = (Scan*) vP;
  char  out[2600];
  char  log[2600];
  Str   s = { NULL, 0, 0 };

  snprintf(out, sizeof(out), "%s/scan.json", sP->dir);
  snprintf(log, sizeof(log), "%s/scan.log", sP->dir);
  unlink(out);
  unlink(log);

  ReaderArgs r;
  readerArgv(&sP->ask, sP->tools, sP->python, sP->ctx, sP->ren, out, true, &r);
  int code = exitCode(runToLog(r.v, log, 3600));

  char* report = fileText(out);
  char* text   = fileText(log);

  strAddf(&s, "{\"source\": \"%s\", \"exitCode\": %d", sP->ask.source, code);
  strAdd(&s, ", \"scan\": ");    strAdd(&s, ((report != NULL) && (report[0] == '{')) ? report : "null");
  strAdd(&s, ", \"log\": ");     strAddJson(&s, (text != NULL) ? text : "");
  strAdd(&s, ", \"context\": "); strAddJson(&s, (sP->ctx[0] != 0) ? sP->ctx : NULL);
  strAdd(&s, ", \"rename\": ");  strAddJson(&s, (sP->ren[0] != 0) ? sP->ren : NULL);
  strAdd(&s, "}");

  if (report != NULL) free(report);
  if (text != NULL)   free(text);

  pthread_mutex_lock(&jMutex);
  job.busy = false;
  pthread_mutex_unlock(&jMutex);

  respondStr(sP->connP, 200, &s);
  corHttpResume(sP->connP);
  free(sP);
  return NULL;
}

static bool threadGo(void* (*fn)(void*), void* arg)
{
  pthread_t      t;
  pthread_attr_t attr;

  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  bool ok = (pthread_create(&t, &attr, fn, arg) == 0);
  pthread_attr_destroy(&attr);
  return ok;
}

//
// claimJob - one at a time: the scan or migration about to run marks it; false: one runs (409 said)
//
static bool claimJob(CorHttpConn* connP)
{
  pthread_mutex_lock(&jMutex);
  if (job.busy)
  {
    char err[256];
    snprintf(err, sizeof(err), "a migration (or a scan) runs - into '%s'", job.target);
    pthread_mutex_unlock(&jMutex);
    serveError(connP, 409, "Busy", err);
    return false;
  }
  job.busy = true;
  pthread_mutex_unlock(&jMutex);
  return true;
}

static void unclaimJob(void)
{
  pthread_mutex_lock(&jMutex);
  job.busy = false;
  pthread_mutex_unlock(&jMutex);
}



// -----------------------------------------------------------------------------
//
// scanRequest / startRequest - POST /api/run/migrate/scan, /start
//
static void scanRequest(CorHttpConn* connP)
{
  char  err[1024];
  Scan* sP = calloc(1, sizeof(Scan));

  if (askParse(connP, &sP->ask, false, err, sizeof(err)) == false)
  {
    free(sP);
    serveError(connP, 400, "Bad request", err);
    return;
  }
  if (toolsCheck(sP->ask.source, sP->ask.troe[0] != 0, sP->tools, sizeof(sP->tools), sP->python, sizeof(sP->python), err, sizeof(err)) == false)
  {
    free(sP);
    serveError(connP, 424, "Not ready to migrate", err);
    return;
  }
  if (migrateDir(sP->ask.target, sP->dir, sizeof(sP->dir)) == false)
  {
    free(sP);
    serveError(connP, 503, "No run directory", "no $HOME and no $XDG_DATA_HOME");
    return;
  }
  if (filesWrite(&sP->ask, sP->dir, sP->ctx, sizeof(sP->ctx), sP->ren, sizeof(sP->ren), err, sizeof(err)) == false)
  {
    free(sP);
    serveError(connP, 400, "Bad request", err);
    return;
  }
  if (claimJob(connP) == false)
  {
    free(sP);
    return;
  }

  sP->connP = connP;
  corHttpSuspend(connP);
  if (threadGo(scanThread, sP) == false)
  {
    unclaimJob();
    serveError(connP, 500, "No thread", "no thread for the scan");
    corHttpResume(connP);
    free(sP);
  }
}

static void startRequest(CorHttpConn* connP)
{
  char err[1024];
  char dir[2400];
  char tools[2048];
  char python[1024];
  char ctx[2500];
  char ren[2500];
  Ask  a;

  if (askParse(connP, &a, true, err, sizeof(err)) == false)
  {
    serveError(connP, 400, "Bad request", err);
    return;
  }
  if (toolsCheck(a.source, a.troe[0] != 0, tools, sizeof(tools), python, sizeof(python), err, sizeof(err)) == false)
  {
    serveError(connP, 424, "Not ready to migrate", err);
    return;
  }
  if (migrateDir(a.target, dir, sizeof(dir)) == false)
  {
    serveError(connP, 503, "No run directory", "no $HOME and no $XDG_DATA_HOME");
    return;
  }

  if (filesWrite(&a, dir, ctx, sizeof(ctx), ren, sizeof(ren), err, sizeof(err)) == false)
  {
    serveError(connP, 400, "Bad request", err);
    return;
  }

  if (claimJob(connP) == false)
    return;

  if (runMigrateClaim(a.target, true, err, sizeof(err)) == false)
  {
    unclaimJob();
    serveError(connP, 409, "Not a target now", err);
    return;
  }

  a.termsP  = NULL;                              // the request's tree: gone after the answer - the files hold them
  a.renameP = NULL;

  pthread_mutex_lock(&jMutex);
  job.ran          = true;
  job.ask          = a;
  job.exportStatus = -1;
  job.importStatus = -1;
  job.started      = time(NULL);
  job.ended        = 0;
  job.why[0]       = 0;
  job.warnings[0]  = 0;
  job.backupDir[0] = 0;
  snprintf(job.target, sizeof(job.target), "%s", a.target);
  snprintf(job.source, sizeof(job.source), "%s", a.source);
  snprintf(job.state, sizeof(job.state), "running");
  snprintf(job.step, sizeof(job.step), "%s", (strcmp(a.backup, "now") == 0) ? "backup" : "export");
  snprintf(job.logPath, sizeof(job.logPath), "%s/migrate.log", dir);
  unlink(job.logPath);
  logAppend(job.logPath, "migration from %s (%s) into '%s'; the backup: %s", (strcmp(a.source, "orion") == 0) ? "Orion (NGSIv2)" : "Orion-LD",
            a.db, a.target, (strcmp(a.backup, "now") == 0) ? "taken now" : (strcmp(a.backup, "have") == 0) ? "the user has one" : "none - the target holds no data");
  pthread_mutex_unlock(&jMutex);

  if (threadGo(startThread, NULL) == false)
  {
    runMigrateClaim(a.target, false, err, sizeof(err));
    jobEnd("failed", "no thread for the migration");
    serveError(connP, 500, "No thread", "no thread for the migration");
    return;
  }

  Str s = { NULL, 0, 0 };
  strAdd(&s, "{\"job\": ");
  pthread_mutex_lock(&jMutex);
  jobRender(&s);
  pthread_mutex_unlock(&jMutex);
  strAdd(&s, "}");
  respondStr(connP, 202, &s);
}



// -----------------------------------------------------------------------------
//
// stateRequest - GET /api/run/migrate
//
static void stateRequest(CorHttpConn* connP)
{
  char tools[2048];
  char python[1024];
  Str  s = { NULL, 0, 0 };

  toolsFind(tools, sizeof(tools), python, sizeof(python));
  bool pymongo = (python[0] != 0) && pythonHas(python, "pymongo");
  bool psycopg = (python[0] != 0) && (pythonHas(python, "psycopg") || pythonHas(python, "psycopg2"));

  strAdd(&s, "{\"tools\": {\"dir\": "); strAddJson(&s, (tools[0] != 0) ? tools : NULL);
  strAdd(&s, ", \"python\": ");         strAddJson(&s, (python[0] != 0) ? python : NULL);
  strAddf(&s, ", \"pymongo\": %s, \"psycopg\": %s}", pymongo ? "true" : "false", psycopg ? "true" : "false");
  strAdd(&s, ", \"job\": ");
  pthread_mutex_lock(&jMutex);
  jobRender(&s);
  strAddf(&s, ", \"busy\": %s}", job.busy ? "true" : "false");
  pthread_mutex_unlock(&jMutex);

  respondStr(connP, 200, &s);
}



// -----------------------------------------------------------------------------
//
// migrateRequest - /api/run/migrate...
//
void migrateRequest(CorHttpConn* connP, const char* path)
{
  bool get  = (strcmp(connP->method.s, "GET") == 0);
  bool post = (strcmp(connP->method.s, "POST") == 0);

  if (strcmp(path, "/api/run/migrate") == 0)
  {
    if (get) stateRequest(connP); else serveError(connP, 405, "Method not allowed", path);
  }
  else if (strcmp(path, "/api/run/migrate/scan") == 0)
  {
    if (post) scanRequest(connP); else serveError(connP, 405, "Method not allowed", path);
  }
  else if (strcmp(path, "/api/run/migrate/start") == 0)
  {
    if (post) startRequest(connP); else serveError(connP, 405, "Method not allowed", path);
  }
  else if (strcmp(path, "/api/run/migrate/target") == 0)
  {
    char name[65] = "";
    if (!get || (queryParam((connP->query.s != NULL) ? connP->query.s : "", "name", name, sizeof(name)) == false) || (name[0] == 0))
    {
      serveError(connP, get ? 400 : 405, get ? "Bad request" : "Method not allowed", "GET ?name=<a broker kept>");
      return;
    }
    int  has = runMigrateHasData(name);
    int  max = runMigrateTenantMax(name);
    Str  s   = { NULL, 0, 0 };
    strAdd(&s, "{\"name\": "); strAddJson(&s, name);
    strAddf(&s, ", \"hasData\": %s", (has == 1) ? "true" : (has == 0) ? "false" : "null");
    if (max > 0) strAddf(&s, ", \"tenantMax\": %d}", max); else strAdd(&s, ", \"tenantMax\": null}");
    respondStr(connP, 200, &s);
  }
  else if (strcmp(path, "/api/run/migrate/log") == 0)
  {
    char logPath[2400];
    pthread_mutex_lock(&jMutex);
    snprintf(logPath, sizeof(logPath), "%s", job.logPath);
    pthread_mutex_unlock(&jMutex);

    if (!get)                serveError(connP, 405, "Method not allowed", path);
    else if (logPath[0] == 0) serveError(connP, 404, "No migration", "no migration ran since c3 started");
    else                     serveFileRange(connP, logPath, "text/plain; charset=utf-8", 0);
  }
  else
    serveError(connP, 404, "Not found", path);
}
