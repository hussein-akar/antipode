package com.example.orders.client

import java.util.UUID
import org.springframework.beans.factory.annotation.Value
import org.springframework.http.HttpEntity
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.MediaType
import org.springframework.stereotype.Component
import org.springframework.web.client.RestTemplate

/**
 * Outbound notifications. The old client, and the awkward one to read: the URL is assembled at the
 * call site rather than declared once.
 */
@Component
class NotifierGateway(
    private val restTemplate: RestTemplate,
    @Value("\${notifier.url}") private val notifierUrl: String,
) {

    fun sendOrderConfirmation(orderId: UUID, email: String): NotificationReceipt {
        val headers = HttpHeaders().apply { contentType = MediaType.APPLICATION_JSON }
        val body = NotificationRequest(
            channel = "EMAIL",
            recipient = email,
            template = "ORDER_CONFIRMATION",
            variables = mapOf("orderId" to orderId.toString()),
        )
        val response = restTemplate.postForEntity(
            "$notifierUrl/api/notifications",
            HttpEntity(body, headers),
            NotificationReceipt::class.java,
        )
        return response.body!!
    }

    fun status(notificationId: UUID): NotificationReceipt =
        restTemplate.getForObject(
            "$notifierUrl/api/notifications/{notificationId}",
            NotificationReceipt::class.java,
            notificationId,
        )!!

    fun suppress(recipient: String) {
        restTemplate.exchange(
            "$notifierUrl/api/suppressions/{recipient}",
            HttpMethod.PUT,
            HttpEntity.EMPTY,
            Void::class.java,
            recipient,
        )
    }
}

data class NotificationRequest(
    val channel: String,
    val recipient: String,
    val template: String,
    val variables: Map<String, String>,
)

data class NotificationReceipt(
    val notificationId: UUID,
    val status: String,
    val acceptedAt: String,
)
