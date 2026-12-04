package com.exceptioncoder.toolbox.llm.spi;

import java.util.Optional;

/** Consultation owner resolves policy at execution time; the chat engine owns native handles. */
public interface ConsultationRuntimePolicy {
    Optional<Selection> resolve(String runtimeSessionId, Long ownerId);
    /** Server-owned account used before a consultation is created. */
    default Optional<String> draftCodexHome() { return Optional.empty(); }
    /** Saved history is readable independently of archive state and AI login. */
    default Optional<String> savedHistory(String runtimeSessionId, Long ownerId) { return Optional.empty(); }

    /** Registers the chat engine’s successful native fork as a new consultation. */
    default boolean registerFork(String sourceRuntimeId, Long ownerId, String newRuntimeId, String codexHome) { return false; }

    record Selection(String consultationId, String codexHome, String model, long version,
                     String businessContext, String reasoningEffort, String speed) {
        public Selection(String consultationId, String codexHome, String model, long version, String businessContext) {
            this(consultationId, codexHome, model, version, businessContext, "low", "default");
        }
    }
}
