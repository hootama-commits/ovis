package sh.ovis.app;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The PC's bridge registry, read as Ovis on a PC reads it (apps/host/services/machines/remote-host.ts POSIX_REGISTRATIONS,
 * carried here byte for byte; apps/host/services/machines/registry-script-copies.test.ts holds every copy to it): the new
 * folder, ~/.ovis/bridges, only from paths no other account can change, in the same command that reads it. A path the PC
 * finds unsafe refuses the whole PC before the phone sends anything there, as iOS's RegistryCheck.swift does.
 */
final class RegistryCheck {
    private RegistryCheck() {}

    static final String SCRIPT = "ovis_uid=$(id -u); ovis_stop=\novis_pathstat() { if test \"$ovis_os\" = Darwin; then stat -f '%d:%i %Lp %u' \"$1\" 2>/dev/null; else stat -c '%d:%i %a %u' \"$1\" 2>/dev/null; fi; }\novis_fdstat() { if test \"$ovis_os\" = Darwin; then stat -f '%d:%i %Lp %u' <&3 2>/dev/null; else stat -L -c '%d:%i %a %u' /dev/fd/3 2>/dev/null; fi; }\novis_acl() { if test \"$ovis_os\" = Darwin; then ovis_l=$(ls -led \"$1\" 2>/dev/null) || return 1; printf '%s\n' \"$ovis_l\" | awk 'NR == 1 { if ($0 !~ /^[-bcdlps][-rwxsStT]{9}[+@]* +[0-9]+ +[^ ]+ /) bad = 1; owner = $3; next } { if ($0 !~ /^ *[0-9]+: (user|group):[^ ]+ (inherited )?(allow|deny) [a-z_,]+$/) { bad = 1; next } who = $2; kind = ($3 == \"inherited\") ? $4 : $3; n = split($NF, rights, \",\"); for (i = 1; i <= n; i++) { r = rights[i]; harmless = r ~ /^(read|readattr|readextattr|readsecurity|list|search|execute|file_inherit|directory_inherit|limit_inherit|only_inherit)$/; known = harmless || r ~ /^(write|append|delete|delete_child|writeattr|writeextattr|writesecurity|chown|add_file|add_subdirectory)$/; if (!known || (kind == \"allow\" && who != \"user:\" owner && !harmless)) bad = 1 } } END { exit (NR >= 1 && !bad) ? 0 : 1 }'; return $?; fi; ovis_t=$(awk -v p=\"$1\" 'function oct(t) { return substr(t, 1, 1) * 64 + substr(t, 2, 1) * 8 + substr(t, 3, 1) } function dec(s, out) { out = \"\"; while (match(s, /\\\\[0-7][0-7][0-7]/)) { out = out substr(s, 1, RSTART - 1) sprintf(\"%c\", oct(substr(s, RSTART + 1, 3))); s = substr(s, RSTART + 4) } return out s } { t = \"\"; for (i = 7; i <= NF; i++) if ($i == \"-\") { t = $(i + 1); break } m = dec($5); if ((p == m || index(p, (m == \"/\" ? \"/\" : m \"/\")) == 1) && length(m) >= best) { best = length(m); ty = t } } END { print ty }' /proc/self/mountinfo 2>/dev/null); test -n \"$ovis_t\" && test \"$ovis_t\" != nfs4; }\novis_ok() { set -- $1 \"$2\"; test $# = 4 || return 1; case \"$1\" in [0-9]*:[0-9]*) ;; *) return 1;; esac; case \"$1$2$3\" in *[!0-9:]*) return 1;; esac; test \"$3\" = \"$ovis_uid\" || test \"$3\" = 0 || return 1; case \"$2\" in *[2367][0-7]|*[2367]) return 1;; esac; ovis_acl \"$4\"; }\novis_absent() { ovis_l=$(ls -A \"$1\" 2>/dev/null) || return 1; ! printf '%s\n' \"$ovis_l\" | grep -qxF \"$2\"; }\novis_unsafe() { printf 'UNSAFE %s\n' \"$1\"; ovis_stop=1; }\novis_home_ok() { ovis_home=$(cd -P \"$HOME\" 2>/dev/null && pwd -P); if test -L \"${HOME%/}\" || test -z \"$ovis_home\"; then ovis_unsafe \"$HOME\"; return 1; fi; ovis_s=$(ovis_pathstat \"$ovis_home\"); ovis_ids=${ovis_s%% *}; ovis_ok \"$ovis_s\" \"$ovis_home\" && return 0; printf 'HOMEUNSAFE %s\n' \"$ovis_home\"; ovis_stop=1; return 1; }\novis_os=$(uname -s)\novis_read() { ovis_b=$(ovis_fdstat); ovis_a=$(ovis_pathstat \"$1\"); test -n \"$ovis_a\" && test \"$(printf '%s' \"$ovis_a\" | cut -d ' ' -f 1)\" = \"$(printf '%s' \"$ovis_b\" | cut -d ' ' -f 1)\" || return 1; ovis_ok \"$ovis_b\" \"$1\" || return 1; printf 'BODY %s %s\n' \"$1\" \"$(head -c 16385 <&3 | base64 | tr -d '\n')\"; }\nif ovis_home_ok; then ovis_p=$ovis_home; for ovis_c in .ovis bridges; do ovis_q=\"$ovis_p/$ovis_c\"; if test -L \"$ovis_q\"; then ovis_unsafe \"$ovis_q\"; break; fi; if ! test -e \"$ovis_q\"; then ovis_absent \"$ovis_p\" \"$ovis_c\" || ovis_unsafe \"$ovis_q\"; ovis_stop=1; break; fi; if ! test -d \"$ovis_q\" || ! ovis_ok \"$(ovis_pathstat \"$ovis_q\")\" \"$ovis_q\"; then ovis_unsafe \"$ovis_q\"; break; fi; ovis_p=$ovis_q; done\n  if test -z \"$ovis_stop\" && ! ls -A \"$ovis_p\" >/dev/null 2>&1; then ovis_unsafe \"$ovis_p\"; fi\n  if test -z \"$ovis_stop\"; then for ovis_f in \"$ovis_p/\"*.json; do test -e \"$ovis_f\" || test -L \"$ovis_f\" || continue; if test -L \"$ovis_f\" || ! test -f \"$ovis_f\"; then ovis_unsafe \"$ovis_f\"; break; fi; ovis_read \"$ovis_f\" 3<\"$ovis_f\" || { ovis_unsafe \"$ovis_f\"; break; }; done; fi\nfi";

    /** The phone's read of the PC's registrations: {@link #reading} with the PC's own script. */
    static final String READ = reading(SCRIPT);

    /**
     * An old bridge's registrations read as the phones read them before the new folder: a file that is not a link, its
     * bridge alive (kill -0), each as a `D <json>` line.
     */
    static final String LEGACY =
        "for f in \"$HOME/.config/herdr-web-ui/bridges/\"*.json; do test -f \"$f\" && test ! -L \"$f\" || continue; " +
        "c=$(head -c 16384 \"$f\" | tr -d '\\n'); pid=$(printf '%s' \"$c\" | sed -n 's/.*\"pid\":\\([0-9][0-9]*\\).*/\\1/p'); " +
        "test -n \"$pid\" && kill -0 \"$pid\" 2>/dev/null && printf 'D %s\\n' \"$c\"; done";

    /**
     * `strict`'s answer (the PC's own read of the new folder) as printed, with a `D <json>` line after each registration
     * (`BODY <path> <base64>`) whose bridge is alive; only when it printed no registration and refused nothing, an old
     * bridge's registrations ({@link #LEGACY}). A refused new folder never falls back to the old path. Run by sh, as Ovis on
     * a PC runs its own (apps/host/services/machines/ssh.ts run), whatever the account's login shell: zsh, a Mac's, would
     * neither split words as the script expects nor let a glob that matches nothing pass.
     */
    static String reading(String strict) {
        String inner = "{ " + strict + "\n} | { ovis_seen=; while IFS= read -r l; do case \"$l\" in " +
            "'BODY '*) ovis_seen=1; printf '%s\\n' \"$l\"; c=$(printf '%s' \"${l##* }\" | base64 -d 2>/dev/null | tr -d '\\n'); " +
            "pid=$(printf '%s' \"$c\" | sed -n 's/.*\"pid\":\\([0-9][0-9]*\\).*/\\1/p'); test -n \"$pid\" && kill -0 \"$pid\" 2>/dev/null && printf 'D %s\\n' \"$c\";; " +
            "'UNSAFE '*|'HOMEUNSAFE '*) ovis_seen=1; printf '%s\\n' \"$l\";; " +
            "*) printf '%s\\n' \"$l\";; esac; done; test -n \"$ovis_seen\" || " + LEGACY + "; }";
        return "sh -c '" + inner.replace("'", "'\\''") + "'; ";
    }

    /** What fixes a home folder other accounts may change, run on the PC (apps/host/services/machines/machine-setup.ts homeUnsafe). */
    static final String HOME_FIX = "chmod g-w,o-w ~";

    /** The most a registration's JSON may be (remote-host.ts REGISTRATION_BYTES). */
    static final int REGISTRATION_BYTES = 16 * 1024;

    /**
     * Refuses an answer the PC's own read would refuse (remote-host.ts parseDescriptors): first a home folder other accounts
     * may change (`HOMEUNSAFE`) as `home-unsafe` with the command that fixes it, then any other path (`UNSAFE`) as
     * `registry-unsafe`, then a registration that is too big, no JSON object or names no slot (`socket_path`) as
     * `registry-invalid`, each of those two with its path.
     */
    static void require(String answer) throws SshFailure {
        String[] lines = answer.split("\n", -1);
        String home = marked(lines, "HOMEUNSAFE ");
        if (home != null) throw new SshFailure("home-unsafe", home, HOME_FIX);
        String path = marked(lines, "UNSAFE ");
        if (path != null) throw new SshFailure("registry-unsafe", path, path);
        for (String line : lines) {
            if (!line.startsWith("BODY ")) continue;
            String rest = line.substring(5).replaceAll("\r$", "");
            int at = rest.lastIndexOf(' ');
            String where = at < 0 ? "" : rest.substring(0, at);
            if (!registration(at < 0 ? rest : rest.substring(at + 1))) throw new SshFailure("registry-invalid", where, where);
        }
    }

    /** The path the first `marker` line with one names, or null. */
    private static String marked(String[] lines, String marker) {
        for (String line : lines) {
            if (!line.startsWith(marker)) continue;
            String path = line.substring(marker.length()).trim();
            if (!path.isEmpty()) return path;
        }
        return null;
    }

    /** Whether `base64` carries a registration: at most REGISTRATION_BYTES of a JSON object naming its slot. */
    private static boolean registration(String base64) {
        try {
            byte[] bytes = Base64.getDecoder().decode(base64);
            if (bytes.length > REGISTRATION_BYTES) return false;
            Object slot = new JSONObject(new String(bytes, StandardCharsets.UTF_8)).opt("socket_path");
            return slot instanceof String && !((String) slot).isEmpty();
        } catch (IllegalArgumentException | JSONException notOne) {
            return false;
        }
    }
}
