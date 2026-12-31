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
}
