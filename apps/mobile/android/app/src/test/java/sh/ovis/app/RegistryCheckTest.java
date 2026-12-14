package sh.ovis.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** The bridge registry read as Ovis on a PC reads it: what the phone refuses before it sends anything there. */
public class RegistryCheckTest {
    private static final String BRIDGES = "/home/me/.ovis/bridges";

    private static SshFailure refusal(String answer) {
        try {
            RegistryCheck.require(answer);
            return null;
        } catch (SshFailure refused) {
            return refused;
        }
    }

    private static String body(String path, String text) {
        return "BODY " + path + " " + Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void refusesEveryPathThePcFoundUnsafeAndNamesIt() {
        // what the script prints for a registration writable by anyone, a link, carrying an ACL, on an NFSv4 mount, or
        // whose open file is not the one its path names
        for (String path : new String[] { BRIDGES + "/world.json", BRIDGES + "/link.json", BRIDGES, BRIDGES + "/acl.json", BRIDGES + "/swapped.json" }) {
            SshFailure refused = refusal("Linux\nx86_64\nUNSAFE " + path + "\nlauncher=plugin\n");
            assertNotNull(path, refused);
            assertEquals("registry-unsafe", refused.kind);
            assertEquals(path, refused.getMessage());
            assertEquals(path, refused.command);
        }
    }

    @Test
    public void refusesAHomeFolderOthersMayChangeWithTheCommandThatFixesIt() {
        SshFailure refused = refusal("Linux\nx86_64\nHOMEUNSAFE /home/me\nlauncher=plugin\n");
        assertNotNull(refused);
        assertEquals("home-unsafe", refused.kind);
        assertEquals("/home/me", refused.getMessage());
        assertEquals("chmod g-w,o-w ~", refused.command);
        assertEquals("home-unsafe", refusal("UNSAFE " + BRIDGES + "\nHOMEUNSAFE /home/me\n").kind);
    }

    @Test
    public void refusesABodyThatIsNoRegistrationWithItsPath() {
        // as remote-host.ts parseDescriptors: past 16 KiB, not a JSON object, no slot named, or not base64 at all
        String[] bodies = {
            body(BRIDGES + "/big.json", "{\"socket_path\":\"/h/herdr.sock\",\"pad\":\"" + "x".repeat(16 * 1024) + "\"}"),
            body(BRIDGES + "/list.json", "[]"),
            body(BRIDGES + "/slotless.json", "{\"port\":7400}"),
            body(BRIDGES + "/empty.json", ""),
            "BODY " + BRIDGES + "/garbled.json %%%",
        };
        for (String line : bodies) {
            SshFailure refused = refusal("Linux\nx86_64\n" + line + "\n");
            assertNotNull(line, refused);
            assertEquals("registry-invalid", refused.kind);
            assertTrue(refused.getMessage(), line.startsWith("BODY " + refused.getMessage() + " "));
        }
    }

    @Test
    public void takesAnAnswerWithNothingUnsafe() {
        assertNull(refusal("Linux\nx86_64\n" + body(BRIDGES + "/a1.json", "{\"port\":7400,\"pid\":1,\"socket_path\":\"/h/herdr.sock\"}") + "\nlauncher=plugin\n"));
        assertNull(refusal("Linux\nx86_64\nD {\"port\":7317,\"pid\":1}\nUNSAFE \nlauncher=none\n"));
    }

    @Rule
    public final TemporaryFolder homes = new TemporaryFolder();

    /**
     * The phone's registry read, run by this machine's sh with a fresh HOME after `setup`. An old bridge's registration of
     * port 7317 is in place at the old path ($r); `new` writes a new bridge's, of port 7400, in the new folder ($n). `$$` is
     * a live PID there.
     */
    private String read(String setup) throws IOException, InterruptedException {
        Path home = homes.newFolder().toPath();
        String script = "umask 077; chmod 700 \"$HOME\"; r=\"$HOME/.config/herdr-web-ui/bridges\"; n=\"$HOME/.ovis/bridges\"; mkdir -p \"$r\"; " +
            "printf '{\"port\":7317,\"pid\":%s,\"socket_path\":\"/h/.config/herdr/herdr.sock\"}' \"$$\" > \"$r/a1.json\"; " +
            "new() { mkdir -p \"$n\" && printf '{\"port\":7400,\"pid\":%s,\"socket_path\":\"/h/.config/herdr/herdr.sock\"}' \"${1:-$$}\" > \"$n/a1.json\"; }; " +
            setup + "; " + RegistryCheck.READ;
        ProcessBuilder builder = new ProcessBuilder("sh", "-c", script).redirectErrorStream(true);
        builder.environment().put("HOME", home.toString());
        Process sh = builder.start();
        sh.getOutputStream().close();
        String answer = new String(sh.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertTrue("the read did not end", sh.waitFor(20, TimeUnit.SECONDS));
        return answer.replace(home.toRealPath().toString(), "~").replace(home.toString(), "~");
    }

    private static int port(String answer) {
        return SshLink.parseDiscovery("Linux\nx86_64\n" + answer).port;
    }

    /** The port of every registration the answer names (`D <json>`), in order: what the phone could pick from. */
    private static List<Integer> ports(String answer) throws JSONException {
        List<Integer> ports = new ArrayList<>();
        for (String line : answer.split("\n")) {
            if (line.startsWith("D ")) ports.add(new JSONObject(line.substring(2)).getInt("port"));
        }
        return ports;
    }

    private static boolean names(String answer, String line) {
        return Arrays.asList(answer.split("\n")).contains(line);
    }

    private static final String NEW_BODY = "BODY ~/.ovis/bridges/a1.json ";

    @Test
    public void takesTheNewFoldersRegistrationAndNeverTheOldOne() throws Exception {
        String answer = read("new");
        assertNull(answer, refusal(answer));
        assertEquals(answer, 7400, port(answer));
        assertEquals(answer, List.of(7400), ports(answer));
    }

    @Test
    public void aNewFolderWhoseBridgeIsGoneStillKeepsTheOldPathUnread() throws Exception {
        String answer = read("new 2147483646");
        assertNull(answer, refusal(answer));
        assertTrue(answer, Arrays.stream(answer.split("\n")).anyMatch((line) -> line.startsWith(NEW_BODY)));
        assertEquals(answer, List.of(), ports(answer));
    }

    @Test
    public void refusesANewRegistrationAnyoneMayWriteAndNeverTriesTheOldPath() throws Exception {
        String answer = read("new; chmod 666 \"$n/a1.json\"");
        assertEquals("~/.ovis/bridges/a1.json", refusal(answer).getMessage());
        assertTrue(answer, names(answer, "UNSAFE ~/.ovis/bridges/a1.json"));
        assertEquals(answer, List.of(), ports(answer));
    }

    @Test
    public void refusesANewBridgesFolderAnyoneMayWrite() throws Exception {
        assertEquals("~/.ovis/bridges", refusal(read("new; chmod 777 \"$n\"")).getMessage());
    }

    @Test
    public void refusesANewRegistrationThatIsALink() throws Exception {
        String answer = read("new; mv \"$n/a1.json\" \"$HOME/elsewhere.json\"; ln -s \"$HOME/elsewhere.json\" \"$n/a1.json\"");
        assertEquals("~/.ovis/bridges/a1.json", refusal(answer).getMessage());
        assertEquals(answer, 0, port(answer));
    }

    @Test
    public void refusesANewRegistrationThatIsNoneOrTooBig() throws Exception {
        for (String contents : new String[] { "printf '[]'", "head -c 20000 /dev/zero | tr '\\0' ' '" }) {
            SshFailure refused = refusal(read("new; " + contents + " > \"$n/a1.json\""));
            assertEquals(contents, "registry-invalid", refused.kind);
            assertEquals(contents, "~/.ovis/bridges/a1.json", refused.getMessage());
            assertEquals(contents, "~/.ovis/bridges/a1.json", refused.command);
        }
    }

    @Test
    public void aHomeFolderOthersMayChangeRefusesAndTheOldPathIsNotTried() throws Exception {
        String answer = read("new; chmod 770 \"$HOME\"");
        SshFailure refused = refusal(answer);
        assertEquals("home-unsafe", refused.kind);
        assertEquals("~", refused.getMessage());
        assertEquals(answer, List.of(), ports(answer));
    }

    /**
     * The phone's whole discovery command (SshLink.DISCOVER), run by this machine's sh with a fresh HOME after `setup`,
     * with a herdr there that lists the Ovis plugin: so the answer's last line names the launcher.
     */
    private String discovery(String setup) throws IOException, InterruptedException {
        Path home = homes.newFolder().toPath();
        Path bin = Files.createDirectories(home.resolve(".local/bin"));
        Files.write(bin.resolve("herdr"), "#!/bin/sh\ntest \"$1\" = plugin && echo 'devswha.ovis 1.0'\nexit 0\n".getBytes(StandardCharsets.UTF_8));
        bin.resolve("herdr").toFile().setExecutable(true);
        String script = "umask 077; chmod 700 \"$HOME\"; n=\"$HOME/.ovis/bridges\"; mkdir -p \"$n\"; " + setup + "; " + SshLink.DISCOVER;
        ProcessBuilder builder = new ProcessBuilder("sh", "-c", script).redirectErrorStream(true);
        builder.environment().put("HOME", home.toString());
        Process sh = builder.start();
        sh.getOutputStream().close();
        String answer = new String(sh.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertTrue("the discovery did not end", sh.waitFor(60, TimeUnit.SECONDS));
        return answer;
    }

    /** Forty registrations of bridges that are gone, each near the 16 KiB a registration may be: more than the phone keeps of an answer. */
    private static final String CROWDED = "i=0; while test $i -lt 40; do i=$((i + 1)); " +
        "printf '{\"port\":%s,\"pid\":2147483646,\"socket_path\":\"/h/s%s/herdr.sock\",\"pad\":\"%s\"}' $((7400 + i)) $i \"$(head -c 13000 /dev/zero | tr '\\0' x)\" > \"$n/b$i.json\"; done";

    private static SshFailure discoveryFailure(String answer) {
        try {
            SshLink.discovered(answer);
            return null;
        } catch (SshFailure failed) {
            return failed;
        }
    }

    @Test
    public void readsAWholeCrowdedAnswerToItsLauncherLine() throws Exception {
        String answer = discovery(CROWDED);
        assertTrue(answer.length() > SshLink.OUTPUT_BYTES);
        SshLink.Found found = SshLink.discovered(answer);
        assertEquals("plugin", found.launcher);
        assertEquals(0, found.port);
    }

    @Test
    public void anAnswerCutAtWhatThePhoneKeepsIsIncompleteNeverMissingOvisOrABrokenRegistration() throws Exception {
        String answer = discovery(CROWDED);
        // a cut inside a registration's line, and one just after a whole line: neither may pass for a complete answer
        String insideALine = answer.substring(0, SshLink.OUTPUT_BYTES);
        String atALineEnd = answer.substring(0, answer.lastIndexOf('\n', SshLink.OUTPUT_BYTES) + 1);
        for (String cut : new String[] { insideALine, atALineEnd }) {
            SshFailure failed = discoveryFailure(cut);
            assertNotNull(failed);
            assertEquals("discovery-incomplete", failed.kind);
        }
    }


    @Test
    public void withNoNewRegistrationTheOldPathIsReadWithTodaysChecks() throws Exception {
        assertEquals(7317, port(read("true")));
        assertEquals(7317, port(read("mkdir -p \"$n\"")));
        // an old bridge's registration others may write is still read, as the phones read it before the new folder
        String shared = read("chmod 666 \"$r/a1.json\"");
        assertNull(shared, refusal(shared));
        assertEquals(shared, 7317, port(shared));
        assertEquals(0, port(read("mv \"$r/a1.json\" \"$HOME/elsewhere.json\"; ln -s \"$HOME/elsewhere.json\" \"$r/a1.json\"")));
    }
}
