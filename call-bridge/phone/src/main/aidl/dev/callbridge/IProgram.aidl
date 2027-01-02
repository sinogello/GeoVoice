package dev.callbridge;

/** The call program, for the app that it belongs to: comes with its hello, see Link. */
interface IProgram {
    /** Null if it is connected to the server, else why it is not, in words for the owner. */
    @nullable String problem();

    /** There is a call, or the phone rings. */
    boolean busy();

    /** What it has been told with its hello is different now. */
    oneway void changed();

    /** Ends it for good. A call that is on is hung up. */
    oneway void stop();

    /** Takes away what the phone asks its owner about wireless debugging, without an answer. No app can do that. */
    oneway void closeQuestion();

    // A new one only ever comes after these: a program that is still of the last version answers 0 to it, or false.

    /**
     * Has the phone use this SIM for mobile data, and go back to the one from before in so many seconds, unless endSim() comes first. See "Choosing the SIM"
     * in PROTOCOL.md. 1: done. 2: there is a call. 3: no such SIM. 4: Android has not let it.
     */
    int useSim(int sub, int seconds);

    /** Whether that stays, or goes back now. False: there is nothing any more that could stay. */
    boolean endSim(boolean keep);
}
