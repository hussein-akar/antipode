package com.example.orders.client

import java.math.BigDecimal
import java.util.UUID
import org.springframework.beans.factory.annotation.Value
import org.springframework.http.MediaType
import org.springframework.stereotype.Component
import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.reactive.function.client.bodyToMono

/**
 * The money. Reactive client built against a base URL, so the call sites carry only the path.
 */
@Component
class LedgerGateway(
    builder: WebClient.Builder,
    @Value("\${ledger.base-url}") private val baseUrl: String,
) {
    private val client = builder.baseUrl(baseUrl).build()

    companion object {
        private const val ACCOUNTS = "/api/accounts"
    }

    fun balance(accountId: UUID): BalanceResponse =
        client.get()
            .uri("$ACCOUNTS/{accountId}/balance", accountId)
            .retrieve()
            .bodyToMono<BalanceResponse>()
            .block()!!

    fun placeHold(accountId: UUID, amount: BigDecimal, idempotencyKey: String): HoldResponse =
        client.post()
            .uri("$ACCOUNTS/{accountId}/holds", accountId)
            .contentType(MediaType.APPLICATION_JSON)
            .header("Idempotency-Key", idempotencyKey)
            .bodyValue(HoldRequest(amount, "EUR"))
            .retrieve()
            .bodyToMono<HoldResponse>()
            .block()!!

    fun releaseHold(holdId: UUID) {
        client.delete()
            .uri("/api/holds/{holdId}", holdId)
            .retrieve()
            .bodyToMono<Unit>()
            .block()
    }

    fun postings(accountId: UUID, page: Int): PostingPage =
        client.get()
            .uri { uri ->
                uri.path("$ACCOUNTS/{accountId}/postings")
                    .queryParam("page", page)
                    .queryParam("size", 50)
                    .build(accountId)
            }
            .retrieve()
            .bodyToMono<PostingPage>()
            .block()!!
}

data class HoldRequest(val amount: BigDecimal, val currency: String)

data class HoldResponse(
    val holdId: UUID,
    val accountId: UUID,
    val amount: BigDecimal,
    val currency: String,
    val status: String,
)

data class BalanceResponse(
    val accountId: UUID,
    val available: BigDecimal,
    val booked: BigDecimal,
    val currency: String,
)

data class PostingPage(
    val page: Int,
    val size: Int,
    val total: Long,
    val items: List<Posting>,
)

data class Posting(
    val postingId: UUID,
    val amount: BigDecimal,
    val currency: String,
    val bookedAt: String,
    val description: String,
)
